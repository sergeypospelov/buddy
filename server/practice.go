package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"strings"
)

// PracticeAttempt is the feedback on one spoken answer to a practice task.
type PracticeAttempt struct {
	Transcript string `json:"transcript"`
	Success    bool   `json:"success"`
	Feedback   string `json:"feedback"`
}

// TurnPractice is implemented by AI backends that can run targeted exercises.
type TurnPractice interface {
	PracticeTask(context.Context, ReviewMistake) (string, error)
	PracticeFeedback(ctx context.Context, mistake ReviewMistake, task, transcript string) (success bool, feedback string, err error)
}

const (
	maxPracticeText = 2 << 10
	maxPracticeBody = 32 << 10
)

func validMistake(m ReviewMistake) bool {
	quote := strings.TrimSpace(m.Quote)
	correction := strings.TrimSpace(m.Correction)
	if quote == "" || correction == "" || quote == correction {
		return false
	}
	for _, text := range []string{m.Quote, m.Correction, m.Explanation} {
		if len(text) > maxPracticeText {
			return false
		}
	}
	return true
}

func newPracticeTaskHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Mistake ReviewMistake `json:"mistake"`
		}
		bad := turnError{"invalid_request", http.StatusBadRequest}
		if strings.TrimSpace(strings.Split(r.Header.Get("Content-Type"), ";")[0]) != "application/json" {
			writeTurnError(w, bad)
			return
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, maxPracticeBody+1))
		if err != nil || len(body) > maxPracticeBody || json.Unmarshal(body, &req) != nil || !validMistake(req.Mistake) {
			writeTurnError(w, bad)
			return
		}
		practice, ok := ai.(TurnPractice)
		if !ok {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		task, err := practice.PracticeTask(r.Context(), req.Mistake)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		task = strings.TrimSpace(task)
		if task == "" || len(task) > maxPracticeText {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		json.NewEncoder(w).Encode(map[string]string{"task": task})
	})
}

func newPracticeAttemptHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		audio, mistake, task, err := parsePracticeAttempt(r)
		if err != nil {
			writeTurnError(w, err)
			return
		}
		practice, ok := ai.(TurnPractice)
		if !ok {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		transcript, err := ai.Transcribe(r.Context(), audio)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		transcript = strings.TrimSpace(transcript)
		if transcript == "" {
			writeTurnError(w, turnError{"empty_transcript", http.StatusUnprocessableEntity})
			return
		}
		if len(transcript) > maxTranscript {
			writeTurnError(w, turnError{"invalid_transcript", http.StatusUnprocessableEntity})
			return
		}
		success, feedback, err := practice.PracticeFeedback(r.Context(), mistake, task, transcript)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		feedback = strings.TrimSpace(feedback)
		if feedback == "" {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		if _, ok := ai.(turnHistoryObserver); ok {
			if encoded, encodeErr := json.Marshal(map[string]string{"task": task, "correction": mistake.Correction}); encodeErr == nil {
				w.Header().Set("X-E2E-Practice", string(encoded))
			}
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(PracticeAttempt{Transcript: transcript, Success: success, Feedback: feedback})
	})
}

func parsePracticeAttempt(r *http.Request) ([]byte, ReviewMistake, string, error) {
	var mistake ReviewMistake
	bad := turnError{"invalid_request", http.StatusBadRequest}
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
		return nil, mistake, "", bad
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxTurnBody+1))
	if err != nil {
		return nil, mistake, "", bad
	}
	if len(body) > maxTurnBody {
		return nil, mistake, "", turnError{"request_too_large", http.StatusRequestEntityTooLarge}
	}
	reader := multipart.NewReader(bytes.NewReader(body), params["boundary"])
	var audio []byte
	var task string
	seen := map[string]bool{}
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, mistake, "", bad
		}
		name := part.FormName()
		if name != "audio" && name != "mistake" && name != "task" {
			continue
		}
		if seen[name] {
			return nil, mistake, "", bad
		}
		seen[name] = true
		switch name {
		case "audio":
			if !supportedAudio(part) {
				return nil, mistake, "", turnError{"unsupported_audio", http.StatusUnsupportedMediaType}
			}
			audio, err = io.ReadAll(io.LimitReader(part, maxTurnAudio+1))
			if err != nil {
				return nil, mistake, "", bad
			}
			if len(audio) > maxTurnAudio {
				return nil, mistake, "", turnError{"audio_too_large", http.StatusRequestEntityTooLarge}
			}
		case "mistake":
			data, readErr := io.ReadAll(io.LimitReader(part, maxPracticeBody+1))
			if readErr != nil || len(data) > maxPracticeBody || json.Unmarshal(data, &mistake) != nil {
				return nil, mistake, "", bad
			}
		case "task":
			data, readErr := io.ReadAll(io.LimitReader(part, maxPracticeText+1))
			if readErr != nil || len(data) > maxPracticeText {
				return nil, mistake, "", bad
			}
			task = strings.TrimSpace(string(data))
		}
	}
	if len(audio) == 0 || task == "" || !validMistake(mistake) {
		return nil, mistake, "", bad
	}
	return audio, mistake, task, nil
}

const practiceTaskPrompt = `You are an English teacher. The learner made this mistake in a conversation. Write ONE short speaking task (one or two sentences, in English) that makes the learner naturally use the corrected form. For example, for a past tense mistake ask them to tell you about yesterday. Do not include the answer and do not mention other topics. Reply with JSON {"task": "..."}.`

const practiceFeedbackPrompt = `You are an English teacher checking one spoken answer (a speech transcript; ignore punctuation and capitalisation). Judge ONLY the difficulty being practised, described by the original mistake and its correction; ignore any other issues. "success" is true when the learner used the target form correctly every time it was needed. "feedback" is 1-3 sentences in Russian: say what worked or quote the exact fragment that still has the mistake and how to fix it. Reply with JSON matching the schema.`

var practiceTaskSchema = json.RawMessage(`{"type":"object","properties":{"task":{"type":"string"}},"required":["task"],"additionalProperties":false}`)

var practiceFeedbackSchema = json.RawMessage(`{"type":"object","properties":{"success":{"type":"boolean"},"feedback":{"type":"string"}},"required":["success","feedback"],"additionalProperties":false}`)

func describeMistake(m ReviewMistake) string {
	return "Original fragment: \"" + m.Quote + "\"\nCorrection: \"" + m.Correction + "\"\nExplanation: " + m.Explanation
}

func (g *Groq) PracticeTask(ctx context.Context, mistake ReviewMistake) (string, error) {
	var out struct {
		Task string `json:"task"`
	}
	if err := g.structuredChat(ctx, "practice_task", practiceTaskSchema, practiceTaskPrompt, describeMistake(mistake), &out); err != nil {
		return "", err
	}
	return out.Task, nil
}

func (g *Groq) PracticeFeedback(ctx context.Context, mistake ReviewMistake, task, transcript string) (bool, string, error) {
	var out struct {
		Success  bool   `json:"success"`
		Feedback string `json:"feedback"`
	}
	user := describeMistake(mistake) + "\nTask: " + task + "\nLearner's answer: " + transcript
	if err := g.structuredChat(ctx, "practice_feedback", practiceFeedbackSchema, practiceFeedbackPrompt, user, &out); err != nil {
		return false, "", err
	}
	return out.Success, out.Feedback, nil
}
