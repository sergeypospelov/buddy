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

const (
	maxTurnBody    = 8 << 20
	maxTurnAudio   = 5 << 20
	maxTurnHistory = 256 << 10
	maxHistoryText = 16 << 10
	maxHistoryMsgs = 100
	maxTranscript  = 16 << 10
)

const (
	levelSimple    = "simple"
	levelAdvanced  = "advanced"
	personaTeacher = "teacher"
	personaBarista = "barista"
	maxTurnOption  = 32
)

// TurnOptions carries the conversation style for one reply. Empty values mean
// the default: a simple level with the teacher persona.
type TurnOptions struct {
	Level    string
	Persona  string
	Memories []string
}

func (o TurnOptions) normalized() TurnOptions {
	if o.Level == "" {
		o.Level = levelSimple
	}
	if o.Persona == "" {
		o.Persona = personaTeacher
	}
	return o
}

type TurnAI interface {
	Transcribe(context.Context, []byte) (string, error)
	Reply(context.Context, []DialogueMessage, string, TurnOptions) (string, error)
}

type turnHistoryObserver interface {
	turnHistory() string
}

type turnError struct {
	code   string
	status int
}

func (e turnError) Error() string { return e.code }

func newTurnHandler(ai TurnAI) http.Handler {
	return newTurnHandlerWithStore(ai, nil)
}

func newTurnHandlerWithStore(ai TurnAI, store *Store) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		audio, history, options, err := parseTurn(r)
		if err != nil {
			writeTurnError(w, err)
			return
		}
		if ai == nil {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		var transcript string
		var words []Word
		var uncertain bool
		if detailed, ok := ai.(DetailedTranscriber); ok {
			result, err := detailed.TranscribeDetailed(r.Context(), audio)
			if err != nil {
				writeTurnError(w, mapAIError(err))
				return
			}
			transcript, words, uncertain = result.Text, result.Words, result.Uncertain
		} else {
			transcript, err = ai.Transcribe(r.Context(), audio)
			if err != nil {
				writeTurnError(w, mapAIError(err))
				return
			}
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
		user := userFromRequest(store, r)
		if user != nil && user.Settings.Memory {
			for _, fact := range store.Memories(user.ID) {
				options.Memories = append(options.Memories, fact.Text)
			}
		}
		reply, err := ai.Reply(r.Context(), history, transcript, options)
		if err != nil {
			// The recording was already recognized. Returning the transcript
			// lets the client keep it visible and retry the reply without
			// asking the user to record the same phrase again.
			writeTurnFailure(w, mapAIError(err), transcript, words, uncertain)
			return
		}
		if observer, ok := ai.(turnHistoryObserver); ok {
			w.Header().Set("X-E2E-History", observer.turnHistory())
		}
		reply = strings.TrimSpace(reply)
		if reply == "" {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		if user != nil && user.Settings.Memory {
			store.AddFacts(user.ID, extractFacts(transcript))
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(struct {
			Transcript string `json:"transcript"`
			Reply      string `json:"reply"`
			Words      []Word `json:"words,omitempty"`
			Uncertain  bool   `json:"uncertain,omitempty"`
		}{transcript, reply, words, uncertain})
	})
}

func parseTurn(r *http.Request) ([]byte, []DialogueMessage, TurnOptions, error) {
	invalid := turnError{"invalid_request", http.StatusBadRequest}
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
		return nil, nil, TurnOptions{}, invalid
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxTurnBody+1))
	if err != nil {
		return nil, nil, TurnOptions{}, invalid
	}
	if len(body) > maxTurnBody {
		return nil, nil, TurnOptions{}, turnError{"request_too_large", http.StatusRequestEntityTooLarge}
	}
	reader := multipart.NewReader(bytes.NewReader(body), params["boundary"])
	var audio []byte
	var history []DialogueMessage
	var options TurnOptions
	seenAudio, seenHistory := false, false
	seenLevel, seenPersona := false, false
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, nil, TurnOptions{}, invalid
		}
		switch part.FormName() {
		case "audio":
			if seenAudio {
				return nil, nil, TurnOptions{}, invalid
			}
			seenAudio = true
			if !supportedAudio(part) {
				return nil, nil, TurnOptions{}, turnError{"unsupported_audio", http.StatusUnsupportedMediaType}
			}
			audio, err = io.ReadAll(io.LimitReader(part, maxTurnAudio+1))
			if err != nil {
				return nil, nil, TurnOptions{}, invalid
			}
			if len(audio) > maxTurnAudio {
				return nil, nil, TurnOptions{}, turnError{"audio_too_large", http.StatusRequestEntityTooLarge}
			}
		case "history":
			if seenHistory {
				return nil, nil, TurnOptions{}, invalid
			}
			seenHistory = true
			data, readErr := io.ReadAll(io.LimitReader(part, maxTurnHistory+1))
			if readErr != nil || len(data) > maxTurnHistory || json.Unmarshal(data, &history) != nil {
				return nil, nil, TurnOptions{}, turnError{"invalid_history", http.StatusBadRequest}
			}
		case "level":
			if seenLevel || !readOption(part, &options.Level) {
				return nil, nil, TurnOptions{}, invalid
			}
			seenLevel = true
		case "persona":
			if seenPersona || !readOption(part, &options.Persona) {
				return nil, nil, TurnOptions{}, invalid
			}
			seenPersona = true
		}
	}
	if !seenAudio || len(audio) == 0 || !seenHistory || !validHistory(history) || !validOptions(options) {
		return nil, nil, TurnOptions{}, invalid
	}
	return audio, history, options.normalized(), nil
}

func readOption(part *multipart.Part, target *string) bool {
	data, err := io.ReadAll(io.LimitReader(part, maxTurnOption+1))
	if err != nil || len(data) > maxTurnOption {
		return false
	}
	*target = string(data)
	return true
}

func validOptions(options TurnOptions) bool {
	switch options.Level {
	case "", levelSimple, levelAdvanced:
	default:
		return false
	}
	switch options.Persona {
	case "", personaTeacher, personaBarista:
	default:
		return false
	}
	return true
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

func writeTurnFailure(w http.ResponseWriter, err turnError, transcript string, words []Word, uncertain bool) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(err.status)
	json.NewEncoder(w).Encode(struct {
		Code       string `json:"code"`
		Transcript string `json:"transcript,omitempty"`
		Words      []Word `json:"words,omitempty"`
		Uncertain  bool   `json:"uncertain,omitempty"`
	}{err.code, transcript, words, uncertain})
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
