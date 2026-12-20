package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"strings"
)

// PreviewAI recognizes audio that is still being recorded. It is optional: a
// provider without partial recognition simply shows no draft.
type PreviewAI interface {
	Preview(context.Context, []byte) (string, error)
}

// newPreviewHandler serves POST /v1/preview with the recording accumulated so
// far. It never generates a Buddy reply and never writes to the dialogue.
func newPreviewHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeTurnError(w, turnError{"invalid_request", http.StatusMethodNotAllowed})
			return
		}
		audio, err := parsePreview(r)
		if err != nil {
			writeTurnError(w, err)
			return
		}
		if ai == nil {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		var text string
		if previewer, ok := ai.(PreviewAI); ok {
			text, err = previewer.Preview(r.Context(), audio)
		} else if detailed, ok := ai.(DetailedTranscriber); ok {
			var transcript Transcript
			transcript, err = detailed.TranscribeDetailed(r.Context(), audio)
			text = transcript.Text
		} else {
			text, err = ai.Transcribe(r.Context(), audio)
		}
		if err != nil {
			// Partial WebM fragments are frequently undecodable. That is not a
			// user-visible failure: the draft simply stays empty until the next
			// attempt or the final turn.
			if errors.Is(err, errInvalidAudio) || errors.Is(err, context.Canceled) {
				writeJSON(w, http.StatusOK, map[string]string{"text": ""})
				return
			}
			writeTurnError(w, mapAIError(err))
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"text": strings.TrimSpace(text)})
	})
}

func parsePreview(r *http.Request) ([]byte, error) {
	invalid := turnError{"invalid_request", http.StatusBadRequest}
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
		return nil, invalid
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxTurnAudio+2<<10))
	if err != nil {
		return nil, invalid
	}
	reader := multipart.NewReader(bytes.NewReader(body), params["boundary"])
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			return nil, invalid
		}
		if err != nil {
			return nil, invalid
		}
		if part.FormName() != "audio" {
			continue
		}
		if !supportedAudio(part) {
			return nil, turnError{"unsupported_audio", http.StatusUnsupportedMediaType}
		}
		audio, err := io.ReadAll(io.LimitReader(part, maxTurnAudio+1))
		if err != nil || len(audio) == 0 {
			return nil, invalid
		}
		if len(audio) > maxTurnAudio {
			return nil, turnError{"audio_too_large", http.StatusRequestEntityTooLarge}
		}
		return audio, nil
	}
}
