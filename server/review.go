package main

import (
	"encoding/json"
	"io"
	"log"
	"net/http"
)

const maxReviewBody = 256 << 10

type reviewRequest struct {
	History []DialogueMessage `json:"history"`
}

func newReviewHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, maxReviewBody+1))
		if err != nil || len(body) > maxReviewBody {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		var request reviewRequest
		if json.Unmarshal(body, &request) != nil || !validHistory(request.History) || !hasUserMessage(request.History) {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		if ai == nil {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		review, err := ai.Review(r.Context(), request.History)
		if err == nil {
			review, err = normalizeReview(review)
		}
		if err != nil {
			log.Printf("review failed: %v", err)
			writeTurnError(w, mapAIError(err))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(review)
	})
}

func hasUserMessage(history []DialogueMessage) bool {
	for _, message := range history {
		if message.Role == "user" {
			return true
		}
	}
	return false
}
