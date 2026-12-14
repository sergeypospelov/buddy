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

type TurnAI interface {
	Transcribe(context.Context, []byte) (string, error)
	Reply(context.Context, []DialogueMessage, string, ReplyOptions) (string, error)
}

type turnHistoryObserver interface {
	turnHistory() string
}

type turnOptionsObserver interface {
	turnOptions() string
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
			// The recording was already transcribed. Keep that transcript in
			// the error body so the client can show it and retry generation
			// without asking the user to record again.
			writeTurnErrorWithTranscript(w, mapAIError(err), transcript)
			return
		}
		if observer, ok := ai.(turnHistoryObserver); ok {
			w.Header().Set("X-E2E-History", observer.turnHistory())
		}
		if observer, ok := ai.(turnOptionsObserver); ok {
			w.Header().Set("X-E2E-Options", observer.turnOptions())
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
	options := ReplyOptions{}
	seen := map[string]bool{}
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, nil, ReplyOptions{}, turnError{"invalid_request", http.StatusBadRequest}
		}
		name := part.FormName()
		switch name {
		case "audio", "history", "partner", "level", "opener":
			if seen[name] {
				return nil, nil, ReplyOptions{}, turnError{"invalid_request", http.StatusBadRequest}
			}
			seen[name] = true
		default:
			continue
		}
		switch name {
		case "audio":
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
			data, readErr := io.ReadAll(io.LimitReader(part, maxTurnHistory+1))
			if readErr != nil || len(data) > maxTurnHistory || json.Unmarshal(data, &history) != nil {
				return nil, nil, ReplyOptions{}, turnError{"invalid_history", http.StatusBadRequest}
			}
		case "partner":
			data, readErr := io.ReadAll(io.LimitReader(part, 65))
			if readErr != nil || len(data) > 64 {
				return nil, nil, ReplyOptions{}, turnError{"invalid_request", http.StatusBadRequest}
			}
			options.Partner = strings.TrimSpace(string(data))
		case "level":
			data, readErr := io.ReadAll(io.LimitReader(part, 65))
			if readErr != nil || len(data) > 64 {
				return nil, nil, ReplyOptions{}, turnError{"invalid_request", http.StatusBadRequest}
			}
			options.Level = strings.TrimSpace(string(data))
		case "opener":
			data, readErr := io.ReadAll(io.LimitReader(part, maxOpenerText+1))
			if readErr != nil || len(data) > maxOpenerText {
				return nil, nil, ReplyOptions{}, turnError{"invalid_request", http.StatusBadRequest}
			}
			options.Opener = strings.TrimSpace(string(data))
		}
	}
	if !seen["audio"] || len(audio) == 0 || !seen["history"] || !validHistory(history) {
		return nil, nil, ReplyOptions{}, turnError{"invalid_request", http.StatusBadRequest}
	}
	options, ok := normalizeOptions(options)
	if !ok {
		return nil, nil, ReplyOptions{}, turnError{"invalid_options", http.StatusBadRequest}
	}
	return audio, history, options, nil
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
	writeTurnErrorWithTranscript(w, cause, "")
}

func writeTurnErrorWithTranscript(w http.ResponseWriter, cause error, transcript string) {
	err, ok := cause.(turnError)
	if !ok {
		err = turnError{"invalid_request", http.StatusBadRequest}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(err.status)
	json.NewEncoder(w).Encode(struct {
		Code       string `json:"code"`
		Transcript string `json:"transcript,omitempty"`
	}{err.code, transcript})
}
