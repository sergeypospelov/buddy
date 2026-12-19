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

type speechDifficulty string

const (
	simpleSpeech   speechDifficulty = "simple"
	advancedSpeech speechDifficulty = "advanced"
)

type conversationPartner string

const (
	buddyPartner conversationPartner = "buddy"
	alexPartner  conversationPartner = "alex"
)

type turnOptions struct {
	difficulty speechDifficulty
	partner    conversationPartner
}

type TurnAI interface {
	Transcribe(context.Context, []byte) (transcription, error)
	Reply(context.Context, []DialogueMessage, string, turnOptions) (string, error)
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
		result, err := ai.Transcribe(r.Context(), audio)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		transcript := strings.TrimSpace(result.Text)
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
			Transcript string           `json:"transcript"`
			Reply      string           `json:"reply"`
			Words      []transcriptWord `json:"words,omitempty"`
		}{transcript, reply, result.Words})
	})
}

func parseTurn(r *http.Request) ([]byte, []DialogueMessage, turnOptions, error) {
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
		return nil, nil, turnOptions{}, turnError{"invalid_request", http.StatusBadRequest}
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxTurnBody+1))
	if err != nil {
		return nil, nil, turnOptions{}, turnError{"invalid_request", http.StatusBadRequest}
	}
	if len(body) > maxTurnBody {
		return nil, nil, turnOptions{}, turnError{"request_too_large", http.StatusRequestEntityTooLarge}
	}
	reader := multipart.NewReader(bytes.NewReader(body), params["boundary"])
	var audio []byte
	var history []DialogueMessage
	options := turnOptions{difficulty: simpleSpeech, partner: buddyPartner}
	seenAudio, seenHistory, seenDifficulty, seenPartner := false, false, false, false
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, nil, turnOptions{}, turnError{"invalid_request", http.StatusBadRequest}
		}
		switch part.FormName() {
		case "audio":
			if seenAudio {
				return nil, nil, turnOptions{}, turnError{"invalid_request", http.StatusBadRequest}
			}
			seenAudio = true
			if !supportedAudio(part) {
				return nil, nil, turnOptions{}, turnError{"unsupported_audio", http.StatusUnsupportedMediaType}
			}
			audio, err = io.ReadAll(io.LimitReader(part, maxTurnAudio+1))
			if err != nil {
				return nil, nil, turnOptions{}, turnError{"invalid_request", http.StatusBadRequest}
			}
			if len(audio) > maxTurnAudio {
				return nil, nil, turnOptions{}, turnError{"audio_too_large", http.StatusRequestEntityTooLarge}
			}
		case "difficulty":
			if seenDifficulty {
				return nil, nil, turnOptions{}, turnError{"invalid_difficulty", http.StatusBadRequest}
			}
			seenDifficulty = true
			data, readErr := io.ReadAll(io.LimitReader(part, int64(len(advancedSpeech)+1)))
			options.difficulty = speechDifficulty(data)
			if readErr != nil || (options.difficulty != simpleSpeech && options.difficulty != advancedSpeech) {
				return nil, nil, turnOptions{}, turnError{"invalid_difficulty", http.StatusBadRequest}
			}
		case "partner":
			if seenPartner {
				return nil, nil, turnOptions{}, turnError{"invalid_partner", http.StatusBadRequest}
			}
			seenPartner = true
			data, readErr := io.ReadAll(io.LimitReader(part, int64(len(buddyPartner)+1)))
			options.partner = conversationPartner(data)
			if readErr != nil || (options.partner != buddyPartner && options.partner != alexPartner) {
				return nil, nil, turnOptions{}, turnError{"invalid_partner", http.StatusBadRequest}
			}
		case "history":
			if seenHistory {
				return nil, nil, turnOptions{}, turnError{"invalid_request", http.StatusBadRequest}
			}
			seenHistory = true
			data, readErr := io.ReadAll(io.LimitReader(part, maxTurnHistory+1))
			if readErr != nil || len(data) > maxTurnHistory || json.Unmarshal(data, &history) != nil {
				return nil, nil, turnOptions{}, turnError{"invalid_history", http.StatusBadRequest}
			}
		}
	}
	if !seenAudio || len(audio) == 0 || !seenHistory || !validHistory(history) {
		return nil, nil, turnOptions{}, turnError{"invalid_request", http.StatusBadRequest}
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
