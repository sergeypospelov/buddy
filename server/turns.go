package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"strings"
)

const (
	maxTurnBody    = 8 << 20
	maxTurnAudio   = 5 << 20
	maxTurnHistory = 256 << 10
	maxHistoryText = 16 << 10
	maxHistoryMsgs = 100
	maxTranscript  = 16 << 10
)

type TurnAI interface {
	Transcribe(context.Context, []byte) (string, error)
	Reply(context.Context, []DialogueMessage, string) (string, error)
}

type turnHistoryObserver interface {
	turnHistory() string
}

type complexityAwareTurnAI interface {
	ReplyWithComplexity(context.Context, []DialogueMessage, string, string) (string, error)
}

type turnComplexityObserver interface {
	turnComplexity() string
}

type personaAwareTurnAI interface {
	ReplyWithPersona(context.Context, []DialogueMessage, string, string, string) (string, error)
}

type turnError struct {
	code   string
	status int
}

func (e turnError) Error() string { return e.code }

func newTurnHandler(ai TurnAI) http.Handler {
	return newTurnHandlerWithState(ai, nil)
}

func newTurnHandlerWithState(ai TurnAI, state *AppState) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		audio, history, complexity, persona, err := parseTurn(r)
		if err != nil {
			writeTurnError(w, err)
			return
		}

		if ai == nil {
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
		var reply string
		if state != nil {
			accountID := r.Header.Get("X-Buddy-Account")
			if facts := state.memory(accountID); len(facts) > 0 {
				memoryText := make([]string, 0, len(facts))
				for _, fact := range facts {
					memoryText = append(memoryText, fact.Text)
				}
				history = append(history, DialogueMessage{Role: "buddy", Text: "Remembered user facts: " + strings.Join(memoryText, "; ")})
			}
		}
		if personaAI, ok := ai.(personaAwareTurnAI); ok {
			reply, err = personaAI.ReplyWithPersona(r.Context(), history, transcript, complexity, persona)
		} else if complexAI, ok := ai.(complexityAwareTurnAI); ok {
			reply, err = complexAI.ReplyWithComplexity(r.Context(), history, transcript, complexity)
		} else {
			reply, err = ai.Reply(r.Context(), history, transcript)
		}
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		if observer, ok := ai.(turnHistoryObserver); ok {
			w.Header().Set("X-E2E-History", observer.turnHistory())
		}
		if observer, ok := ai.(turnComplexityObserver); ok {
			w.Header().Set("X-E2E-Complexity", observer.turnComplexity())
		}
		reply = strings.TrimSpace(reply)
		if reply == "" {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		if state != nil {
			accountID := r.Header.Get("X-Buddy-Account")
			conversationID := r.Header.Get("X-Buddy-Conversation")
			audioData := base64.StdEncoding.EncodeToString(audio)
			conversationID = state.addTurn(accountID, conversationID, transcript, reply, audioData)
			if accountID != "" {
				w.Header().Set("X-Buddy-Conversation", conversationID)
			}
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(struct {
			Transcript string `json:"transcript"`
			Reply      string `json:"reply"`
		}{transcript, reply})
	})
}

func newPreviewHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		audio, err := parsePreviewAudio(r)
		if err != nil {
			writeTurnError(w, err)
			return
		}
		if ai == nil {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		transcript, err := ai.Transcribe(r.Context(), audio)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(struct {
			Transcript string `json:"transcript"`
		}{strings.TrimSpace(transcript)})
	})
}

func parsePreviewAudio(r *http.Request) ([]byte, error) {
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
		return nil, turnError{"invalid_request", http.StatusBadRequest}
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxTurnAudio+1))
	if err != nil || len(body) > maxTurnAudio {
		if len(body) > maxTurnAudio {
			return nil, turnError{"audio_too_large", http.StatusRequestEntityTooLarge}
		}
		return nil, turnError{"invalid_request", http.StatusBadRequest}
	}
	reader := multipart.NewReader(bytes.NewReader(body), params["boundary"])
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, turnError{"invalid_request", http.StatusBadRequest}
		}
		if part.FormName() == "audio" {
			if !supportedAudio(part) {
				return nil, turnError{"unsupported_audio", http.StatusUnsupportedMediaType}
			}
			audio, readErr := io.ReadAll(io.LimitReader(part, maxTurnAudio+1))
			if readErr != nil {
				return nil, turnError{"invalid_request", http.StatusBadRequest}
			}
			if len(audio) == 0 || len(audio) > maxTurnAudio {
				return nil, turnError{"invalid_request", http.StatusBadRequest}
			}
			return audio, nil
		}
	}
	return nil, turnError{"invalid_request", http.StatusBadRequest}
}

func parseTurn(r *http.Request) ([]byte, []DialogueMessage, string, string, error) {
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
		return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxTurnBody+1))
	if err != nil {
		return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
	}
	if len(body) > maxTurnBody {
		return nil, nil, "", "", turnError{"request_too_large", http.StatusRequestEntityTooLarge}
	}
	reader := multipart.NewReader(bytes.NewReader(body), params["boundary"])
	var audio []byte
	var history []DialogueMessage
	var complexity = "simple"
	var persona = "buddy"
	seenAudio, seenHistory, seenComplexity, seenPersona := false, false, false, false
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
		}
		switch part.FormName() {
		case "audio":
			if seenAudio {
				return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
			}
			seenAudio = true
			if !supportedAudio(part) {
				return nil, nil, "", "", turnError{"unsupported_audio", http.StatusUnsupportedMediaType}
			}
			audio, err = io.ReadAll(io.LimitReader(part, maxTurnAudio+1))
			if err != nil {
				return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
			}
			if len(audio) > maxTurnAudio {
				return nil, nil, "", "", turnError{"audio_too_large", http.StatusRequestEntityTooLarge}
			}
		case "history":
			if seenHistory {
				return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
			}
			seenHistory = true
			data, readErr := io.ReadAll(io.LimitReader(part, maxTurnHistory+1))
			if readErr != nil || len(data) > maxTurnHistory || json.Unmarshal(data, &history) != nil {
				return nil, nil, "", "", turnError{"invalid_history", http.StatusBadRequest}
			}
		case "complexity":
			if seenComplexity {
				return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
			}
			seenComplexity = true
			data, readErr := io.ReadAll(io.LimitReader(part, 16))
			if readErr != nil {
				return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
			}
			complexity = strings.TrimSpace(string(data))
			if complexity != "simple" && complexity != "advanced" {
				return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
			}
		case "persona":
			if seenPersona {
				return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
			}
			seenPersona = true
			data, readErr := io.ReadAll(io.LimitReader(part, 16))
			if readErr != nil {
				return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
			}
			persona = strings.TrimSpace(string(data))
			if persona != "buddy" && persona != "barista" && persona != "teacher" {
				return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
			}
		}
	}
	if !seenAudio || len(audio) == 0 || !seenHistory || !validHistory(history) {
		return nil, nil, "", "", turnError{"invalid_request", http.StatusBadRequest}
	}
	return audio, history, complexity, persona, nil
}

func supportedAudio(part *multipart.Part) bool {
	mediaType, _, err := mime.ParseMediaType(part.Header.Get("Content-Type"))
	filename := strings.ToLower(part.FileName())
	return err == nil && (mediaType == "audio/webm" || mediaType == "audio/webm;codecs=opus") && strings.HasSuffix(filename, ".webm")
}

func validHistory(history []DialogueMessage) bool {
	if len(history) > maxHistoryMsgs {
		return false
	}
	for i, message := range history {
		if message.Role != "user" && message.Role != "buddy" || strings.TrimSpace(message.Text) == "" || len(message.Text) > maxHistoryText {
			return false
		}
		if message.Role != []string{"user", "buddy"}[i%2] {
			return false
		}
	}
	return true
}

func mapAIError(err error) turnError {
	switch {
	case errors.Is(err, errInvalidAudio):
		return turnError{"unsupported_audio", http.StatusUnsupportedMediaType}
	case errors.Is(err, ErrGroqRateLimit):
		return turnError{"rate_limited", http.StatusTooManyRequests}
	case errors.Is(err, context.DeadlineExceeded):
		return turnError{"timeout", http.StatusGatewayTimeout}
	default:
		return turnError{"upstream_error", http.StatusBadGateway}
	}
}

func writeTurnError(w http.ResponseWriter, cause error) {
	err, ok := cause.(turnError)
	if !ok {
		err = turnError{"invalid_request", http.StatusBadRequest}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(err.status)
	json.NewEncoder(w).Encode(struct {
		Code string `json:"code"`
	}{err.code})
}
