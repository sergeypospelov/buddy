package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

const maxExerciseBody = 64 << 10

type ExerciseResponse struct {
	Prompt   string `json:"prompt"`
	Feedback string `json:"feedback,omitempty"`
}

type Exerciser interface {
	Exercise(context.Context, ReviewIssue, string) (ExerciseResponse, error)
}

func newExerciseHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, maxExerciseBody+1))
		if err != nil {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		if len(body) > maxExerciseBody {
			writeTurnError(w, turnError{"request_too_large", http.StatusRequestEntityTooLarge})
			return
		}
		var req struct {
			Issue  ReviewIssue `json:"issue"`
			Answer string      `json:"answer"`
		}
		if err := json.Unmarshal(body, &req); err != nil {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		req.Issue.Quote = strings.TrimSpace(req.Issue.Quote)
		req.Issue.Correction = strings.TrimSpace(req.Issue.Correction)
		req.Issue.Explanation = strings.TrimSpace(req.Issue.Explanation)
		req.Answer = strings.TrimSpace(req.Answer)
		if req.Issue.Quote == "" || req.Issue.Correction == "" || req.Issue.Explanation == "" {
			writeTurnError(w, turnError{"invalid_issue", http.StatusBadRequest})
			return
		}
		exerciser, ok := ai.(Exerciser)
		if !ok || ai == nil {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		result, err := exerciser.Exercise(r.Context(), req.Issue, req.Answer)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		result.Prompt = strings.TrimSpace(result.Prompt)
		result.Feedback = strings.TrimSpace(result.Feedback)
		if result.Prompt == "" || (req.Answer != "" && result.Feedback == "") {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		json.NewEncoder(w).Encode(result)
	})
}
