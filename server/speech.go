package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
)

const (
	maxSpeechBody  = 16 << 10
	maxSpeechText  = 4000
	maxSpeechAudio = 8 << 20
)

type speechAI interface {
	Speak(context.Context, string) ([]byte, error)
}

type speechRequest struct {
	Text string `json:"text"`
}

func newSpeechHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		text, err := parseSpeechRequest(r)
		if err != nil {
			writeTurnError(w, err)
			return
		}
		speaker, ok := ai.(speechAI)
		if ai == nil || !ok {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		audio, err := speaker.Speak(r.Context(), text)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		if len(audio) == 0 || len(audio) > maxSpeechAudio {
			writeTurnError(w, mapAIError(ErrGroqResponse))
			return
		}
		w.Header().Set("Content-Type", "audio/wav")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Length", strconv.Itoa(len(audio)))
		w.WriteHeader(http.StatusOK)
		w.Write(audio)
	})
}

func parseSpeechRequest(r *http.Request) (string, error) {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxSpeechBody+1))
	if err != nil {
		return "", turnError{"invalid_request", http.StatusBadRequest}
	}
	if len(body) > maxSpeechBody {
		return "", turnError{"request_too_large", http.StatusRequestEntityTooLarge}
	}
	var payload speechRequest
	decoder := json.NewDecoder(strings.NewReader(string(body)))
	if err := decoder.Decode(&payload); err != nil {
		return "", turnError{"invalid_request", http.StatusBadRequest}
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return "", turnError{"invalid_request", http.StatusBadRequest}
	}
	if strings.TrimSpace(payload.Text) == "" || len(payload.Text) > maxSpeechText {
		return "", turnError{"invalid_request", http.StatusBadRequest}
	}
	return payload.Text, nil
}
