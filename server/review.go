package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

const maxReviewBody = maxTurnHistory + 4096

type ReviewStrength struct {
	Quote       string `json:"quote"`
	Explanation string `json:"explanation"`
}

type ReviewIssue struct {
	Quote       string `json:"quote"`
	Correction  string `json:"correction"`
	Explanation string `json:"explanation"`
}

type ReviewCriterion struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Score       *int   `json:"score"`
	Status      string `json:"status"`
	Example     string `json:"example"`
	Explanation string `json:"explanation"`
}

type ReviewResponse struct {
	Strength ReviewStrength    `json:"strength"`
	Issues   []ReviewIssue     `json:"issues"`
	Criteria []ReviewCriterion `json:"criteria"`
}

type Reviewer interface {
	Review(context.Context, []DialogueMessage) (ReviewResponse, error)
}

var requiredCriteria = []struct {
	id    string
	label string
}{
	{id: "grammar", label: "Грамматика"},
	{id: "tense_consistency", label: "Согласованность времён"},
	{id: "vocabulary", label: "Словарный запас"},
	{id: "coherence", label: "Связность речи"},
}

func normalizeReview(raw ReviewResponse) ReviewResponse {
	issues := make([]ReviewIssue, 0, len(raw.Issues))
	for _, issue := range raw.Issues {
		quote := strings.TrimSpace(issue.Quote)
		correction := strings.TrimSpace(issue.Correction)
		explanation := strings.TrimSpace(issue.Explanation)
		if quote == "" || correction == "" || explanation == "" {
			continue
		}
		issues = append(issues, ReviewIssue{
			Quote:       quote,
			Correction:  correction,
			Explanation: explanation,
		})
	}

	byID := make(map[string]ReviewCriterion, len(raw.Criteria))
	for _, c := range raw.Criteria {
		byID[strings.TrimSpace(c.ID)] = c
	}

	criteria := make([]ReviewCriterion, 0, len(requiredCriteria))
	for _, spec := range requiredCriteria {
		item, ok := byID[spec.id]
		if !ok || item.Status != "scored" || item.Score == nil || *item.Score < 1 || *item.Score > 5 || strings.TrimSpace(item.Example) == "" || strings.TrimSpace(item.Explanation) == "" {
			explanation := strings.TrimSpace(item.Explanation)
			if explanation == "" {
				explanation = "Недостаточно данных для оценки этого критерия."
			}
			criteria = append(criteria, ReviewCriterion{
				ID:          spec.id,
				Label:       spec.label,
				Score:       nil,
				Status:      "insufficient_data",
				Example:     "",
				Explanation: explanation,
			})
			continue
		}
		score := *item.Score
		criteria = append(criteria, ReviewCriterion{
			ID:          spec.id,
			Label:       spec.label,
			Score:       &score,
			Status:      "scored",
			Example:     strings.TrimSpace(item.Example),
			Explanation: strings.TrimSpace(item.Explanation),
		})
	}

	return ReviewResponse{
		Strength: ReviewStrength{
			Quote:       strings.TrimSpace(raw.Strength.Quote),
			Explanation: strings.TrimSpace(raw.Strength.Explanation),
		},
		Issues:   issues,
		Criteria: criteria,
	}
}

func hasUserMessage(history []DialogueMessage) bool {
	for _, message := range history {
		if message.Role == "user" {
			return true
		}
	}
	return false
}

func newReviewHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, maxReviewBody+1))
		if err != nil {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		if len(body) > maxReviewBody {
			writeTurnError(w, turnError{"request_too_large", http.StatusRequestEntityTooLarge})
			return
		}
		var req struct {
			History []DialogueMessage `json:"history"`
		}
		if err := json.Unmarshal(body, &req); err != nil {
			writeTurnError(w, turnError{"invalid_history", http.StatusBadRequest})
			return
		}
		if !validHistory(req.History) {
			writeTurnError(w, turnError{"invalid_history", http.StatusBadRequest})
			return
		}
		if !hasUserMessage(req.History) {
			writeTurnError(w, turnError{"empty_history", http.StatusBadRequest})
			return
		}
		reviewer, ok := ai.(Reviewer)
		if !ok || ai == nil {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		review, err := reviewer.Review(r.Context(), req.History)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		normalized := normalizeReview(review)
		if normalized.Strength.Quote == "" || normalized.Strength.Explanation == "" {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		json.NewEncoder(w).Encode(normalized)
	})
}
