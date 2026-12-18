package main

import (
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"strings"
)

type replyRequest struct {
	History    []DialogueMessage `json:"history"`
	Transcript string            `json:"transcript"`
	Level      string            `json:"level,omitempty"`
	PartnerID  string            `json:"partner_id,omitempty"`
}

func newReplyHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || mediaType != "application/json" {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, maxTurnHistory+maxTranscript+1024))
		if err != nil || len(body) > maxTurnHistory+maxTranscript+1024 {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		var input replyRequest
		decoder := json.NewDecoder(strings.NewReader(string(body)))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&input) != nil {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		input.Transcript = strings.TrimSpace(input.Transcript)
		if len(input.History) > maxTurnHistory || !validHistory(input.History) && len(input.History) != 0 || input.Transcript == "" || len(input.Transcript) > maxTranscript {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		if input.Level == "" {
			input.Level = "simple"
		}
		if input.Level != "simple" && input.Level != "advanced" {
			writeTurnError(w, turnError{"invalid_level", http.StatusBadRequest})
			return
		}
		if input.PartnerID == "" {
			input.PartnerID = "teacher"
		}
		if _, ok := findConversationPartner(input.PartnerID); !ok {
			writeTurnError(w, turnError{"invalid_partner", http.StatusBadRequest})
			return
		}
		if ai == nil {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		reply, err := ai.Reply(r.Context(), input.History, input.Transcript, input.Level, input.PartnerID)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		reply = strings.TrimSpace(reply)
		if reply == "" {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		if observer, ok := ai.(turnHistoryObserver); ok {
			w.Header().Set("X-E2E-History", observer.turnHistory())
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(struct {
			Reply string `json:"reply"`
		}{reply})
	})
}
