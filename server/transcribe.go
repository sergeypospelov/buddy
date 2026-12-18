package main

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

const maxReplyBody = 1 << 20

// newTranscribeHandler transcribes one audio recording without generating a
// reply. The UI uses it both for the live draft while recording and for the
// final transcript after stop.
func newTranscribeHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		audio, err := parseAudioOnly(r)
		if err != nil {
			writeTurnError(w, err)
			return
		}
		if ai == nil {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		transcription, err := ai.Transcribe(r.Context(), audio)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		transcript := strings.TrimSpace(transcription.Text)
		if transcript == "" {
			writeTurnError(w, turnError{"empty_transcript", http.StatusUnprocessableEntity})
			return
		}
		if len(transcript) > maxTranscript {
			writeTurnError(w, turnError{"invalid_transcript", http.StatusUnprocessableEntity})
			return
		}
		words := transcription.Words
		if words == nil {
			words = []WordTiming{}
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(struct {
			Transcript string       `json:"transcript"`
			Words      []WordTiming `json:"words"`
			Uncertain  bool         `json:"uncertain"`
		}{transcript, words, transcription.Uncertain})
	})
}

type replyRequest struct {
	History    []DialogueMessage `json:"history"`
	Transcript string            `json:"transcript"`
	Complexity string            `json:"complexity"`
	Character  string            `json:"character"`
}

// newReplyHandler generates Buddy's reply for an already confirmed transcript,
// so a generation failure never hides or duplicates the user's message.
func newReplyHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, maxReplyBody+1))
		if err != nil || len(body) > maxReplyBody {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		var request replyRequest
		if json.Unmarshal(body, &request) != nil {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		transcript := strings.TrimSpace(request.Transcript)
		complexity, validComplexity := parseComplexity(request.Complexity)
		character, validCharacter := parseCharacter(request.Character)
		if !validHistory(request.History) || transcript == "" || len(transcript) > maxTranscript || !validComplexity || !validCharacter {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		if ai == nil {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		reply, err := ai.Reply(r.Context(), request.History, transcript, complexity, character)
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
			Reply string `json:"reply"`
		}{reply})
	})
}
