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

// TurnDraftTranscriber is implemented by AI backends that can return a draft
// transcription without generating a reply. Groq uses the normal transcription
// path; the e2e fake returns a scripted sequence instead.
type TurnDraftTranscriber interface {
	TranscribeDraft(context.Context, []byte) (string, error)
}

// newDraftHandler returns a partial transcript for the audio captured so far.
// It never calls Reply: a draft must not create an answer or a conversation
// turn before the user stops recording.
func newDraftHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		audio, err := parseDraft(r)
		if err != nil {
			writeTurnError(w, err)
			return
		}
		if ai == nil {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		var transcript string
		if drafter, ok := ai.(TurnDraftTranscriber); ok {
			transcript, err = drafter.TranscribeDraft(r.Context(), audio)
		} else {
			transcript, err = ai.Transcribe(r.Context(), audio)
		}
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		transcript = strings.TrimSpace(transcript)
		if len(transcript) > maxTranscript {
			writeTurnError(w, turnError{"invalid_transcript", http.StatusUnprocessableEntity})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		json.NewEncoder(w).Encode(struct {
			Transcript string `json:"transcript"`
		}{Transcript: transcript})
	})
}

func parseDraft(r *http.Request) ([]byte, error) {
	bad := turnError{"invalid_request", http.StatusBadRequest}
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
		return nil, bad
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxTurnBody+1))
	if err != nil {
		return nil, bad
	}
	if len(body) > maxTurnBody {
		return nil, turnError{"request_too_large", http.StatusRequestEntityTooLarge}
	}
	reader := multipart.NewReader(bytes.NewReader(body), params["boundary"])
	var audio []byte
	seen := false
	for {
		part, partErr := reader.NextPart()
		if errors.Is(partErr, io.EOF) {
			break
		}
		if partErr != nil {
			return nil, bad
		}
		if part.FormName() != "audio" {
			continue
		}
		if seen {
			return nil, bad
		}
		seen = true
		if !supportedAudio(part) {
			return nil, turnError{"unsupported_audio", http.StatusUnsupportedMediaType}
		}
		audio, err = io.ReadAll(io.LimitReader(part, maxTurnAudio+1))
		if err != nil {
			return nil, bad
		}
		if len(audio) > maxTurnAudio {
			return nil, turnError{"audio_too_large", http.StatusRequestEntityTooLarge}
		}
	}
	if !seen || len(audio) == 0 {
		return nil, bad
	}
	return audio, nil
}
