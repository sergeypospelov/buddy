package main

import (
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"strings"
)

const maxSpeechText = 5000

type speechRequest struct {
	Text string `json:"text"`
}

func newSpeechHandler(synthesizer SpeechSynthesizer) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if synthesizer == nil {
			writeTurnError(w, turnError{"tts_not_configured", http.StatusServiceUnavailable})
			return
		}
		mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || mediaType != "application/json" {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, maxSpeechText+1025))
		if err != nil || len(body) > maxSpeechText+1024 {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		var input speechRequest
		decoder := json.NewDecoder(strings.NewReader(string(body)))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&input) != nil || decoder.Decode(&struct{}{}) != io.EOF || strings.TrimSpace(input.Text) == "" || len(input.Text) > maxSpeechText {
			writeTurnError(w, turnError{"invalid_speech_text", http.StatusBadRequest})
			return
		}
		audio, err := synthesizer.Synthesize(r.Context(), input.Text)
		if err != nil {
			writeTurnError(w, turnError{"speech_unavailable", http.StatusBadGateway})
			return
		}
		if len(audio) == 0 || !isMP3Audio(audio) {
			writeTurnError(w, turnError{"speech_unavailable", http.StatusBadGateway})
			return
		}
		w.Header().Set("Content-Type", "audio/mpeg")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		_, _ = w.Write(audio)
	})
}
