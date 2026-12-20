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
	maxOptionLen   = 32
)

const (
	defaultPersona    = "buddy"
	defaultDifficulty = "simple"
)

// allowedPersonas and allowedDifficulties are the conversation settings the
// client may send. Unknown values are rejected before the AI is called.
var (
	allowedPersonas     = map[string]bool{"buddy": true, "barista": true}
	allowedDifficulties = map[string]bool{"simple": true, "complex": true}
)

// ReplyOptions carries the client-selected conversation settings: persona picks
// the partner's system prompt and difficulty tunes the reply vocabulary.
type ReplyOptions struct {
	Persona    string
	Difficulty string
}

type TurnAI interface {
	Transcribe(context.Context, []byte) (string, error)
	Reply(context.Context, []DialogueMessage, string, ReplyOptions) (string, error)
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
		reply, err := ai.Reply(r.Context(), history, transcript, options)
		if err != nil {
			writeTurnError(w, mapAIError(err))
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
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(struct {
			Transcript string `json:"transcript"`
			Reply      string `json:"reply"`
		}{transcript, reply})
	})
}

func parseTurn(r *http.Request) ([]byte, []DialogueMessage, ReplyOptions, error) {
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
		return nil, nil, ReplyOptions{}, turnError{"invalid_request", http.StatusBadRequest}
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxTurnBody+1))
	if err != nil {
		return nil, nil, ReplyOptions{}, turnError{"invalid_request", http.StatusBadRequest}
	}
	if len(body) > maxTurnBody {
		return nil, nil, ReplyOptions{}, turnError{"request_too_large", http.StatusRequestEntityTooLarge}
	}
	reader := multipart.NewReader(bytes.NewReader(body), params["boundary"])
	var audio []byte
	var history []DialogueMessage
	options := ReplyOptions{Persona: defaultPersona, Difficulty: defaultDifficulty}
	seenAudio, seenHistory, seenPersona, seenDifficulty := false, false, false, false
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, nil, ReplyOptions{}, turnError{"invalid_request", http.StatusBadRequest}
		}
		switch part.FormName() {
		case "audio":
			if seenAudio {
				return nil, nil, ReplyOptions{}, turnError{"invalid_request", http.StatusBadRequest}
			}
			seenAudio = true
			if !supportedAudio(part) {
				return nil, nil, ReplyOptions{}, turnError{"unsupported_audio", http.StatusUnsupportedMediaType}
			}
			audio, err = io.ReadAll(io.LimitReader(part, maxTurnAudio+1))
			if err != nil {
				return nil, nil, ReplyOptions{}, turnError{"invalid_request", http.StatusBadRequest}
			}
			if len(audio) > maxTurnAudio {
				return nil, nil, ReplyOptions{}, turnError{"audio_too_large", http.StatusRequestEntityTooLarge}
			}
		case "history":
			if seenHistory {
				return nil, nil, ReplyOptions{}, turnError{"invalid_request", http.StatusBadRequest}
			}
			seenHistory = true
			data, readErr := io.ReadAll(io.LimitReader(part, maxTurnHistory+1))
			if readErr != nil || len(data) > maxTurnHistory || json.Unmarshal(data, &history) != nil {
				return nil, nil, ReplyOptions{}, turnError{"invalid_history", http.StatusBadRequest}
			}
		case "persona":
			if seenPersona {
				return nil, nil, ReplyOptions{}, turnError{"invalid_request", http.StatusBadRequest}
			}
			seenPersona = true
			value, readErr := readOption(part)
			if readErr != nil {
				return nil, nil, ReplyOptions{}, turnError{"invalid_request", http.StatusBadRequest}
			}
			if value != "" {
				options.Persona = value
			}
		case "difficulty":
			if seenDifficulty {
				return nil, nil, ReplyOptions{}, turnError{"invalid_request", http.StatusBadRequest}
			}
			seenDifficulty = true
			value, readErr := readOption(part)
			if readErr != nil {
				return nil, nil, ReplyOptions{}, turnError{"invalid_request", http.StatusBadRequest}
			}
			if value != "" {
				options.Difficulty = value
			}
		}
	}
	if !seenAudio || len(audio) == 0 || !seenHistory || !validHistory(history) {
		return nil, nil, ReplyOptions{}, turnError{"invalid_request", http.StatusBadRequest}
	}
	if !allowedPersonas[options.Persona] || !allowedDifficulties[options.Difficulty] {
		return nil, nil, ReplyOptions{}, turnError{"invalid_request", http.StatusBadRequest}
	}
	return audio, history, options, nil
}

func readOption(part *multipart.Part) (string, error) {
	data, err := io.ReadAll(io.LimitReader(part, maxOptionLen+1))
	if err != nil || len(data) > maxOptionLen {
		return "", errors.New("invalid option")
	}
	return string(data), nil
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
