package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

const (
	maxReviewBody    = 300 << 10
	maxReviewSummary = 4000
	maxReviewItems   = 10
	maxReviewField   = 2000
)

type ReviewStrength struct {
	Quote       string `json:"quote"`
	Explanation string `json:"explanation"`
}

type ReviewError struct {
	Quote       string `json:"quote"`
	Correction  string `json:"correction"`
	Explanation string `json:"explanation"`
}

type ReviewCriterion struct {
	ID          string  `json:"id"`
	Label       string  `json:"label"`
	Score       *int    `json:"score"`
	Example     string  `json:"example,omitempty"`
	Explanation string  `json:"explanation,omitempty"`
}

type ReviewResult struct {
	Summary   string           `json:"summary"`
	Strengths []ReviewStrength `json:"strengths"`
	Errors    []ReviewError    `json:"errors"`
	Criteria  []ReviewCriterion `json:"criteria"`
}

type reviewAI interface {
	Review(context.Context, []DialogueMessage) (ReviewResult, error)
}

type reviewRequest struct {
	History []DialogueMessage `json:"history"`
}

func newReviewHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		history, err := parseReviewRequest(r)
		if err != nil {
			writeTurnError(w, err)
			return
		}
		reviewer, ok := ai.(reviewAI)
		if ai == nil || !ok {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		result, err := reviewer.Review(r.Context(), history)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		result = normalizeReviewResult(result, history)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(result)
	})
}

func parseReviewRequest(r *http.Request) ([]DialogueMessage, error) {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxReviewBody+1))
	if err != nil {
		return nil, turnError{"invalid_request", http.StatusBadRequest}
	}
	if len(body) > maxReviewBody {
		return nil, turnError{"request_too_large", http.StatusRequestEntityTooLarge}
	}
	var payload reviewRequest
	decoder := json.NewDecoder(strings.NewReader(string(body)))
	if err := decoder.Decode(&payload); err != nil {
		return nil, turnError{"invalid_request", http.StatusBadRequest}
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return nil, turnError{"invalid_request", http.StatusBadRequest}
	}
	if len(payload.History) == 0 || !validHistory(payload.History) {
		return nil, turnError{"invalid_request", http.StatusBadRequest}
	}
	return payload.History, nil
}

func normalizeReviewResult(result ReviewResult, history []DialogueMessage) ReviewResult {
	normalized := ReviewResult{
		Summary:   strings.TrimSpace(result.Summary),
		Strengths: make([]ReviewStrength, 0, len(result.Strengths)),
		Errors:    make([]ReviewError, 0, len(result.Errors)),
		Criteria:  make([]ReviewCriterion, 0, 4),
	}
	for _, strength := range result.Strengths {
		quote := strings.TrimSpace(strength.Quote)
		explanation := strings.TrimSpace(strength.Explanation)
		if quote == "" || explanation == "" || len(quote) > maxReviewField || len(explanation) > maxReviewField {
			continue
		}
		normalized.Strengths = append(normalized.Strengths, ReviewStrength{Quote: quote, Explanation: explanation})
		if len(normalized.Strengths) == maxReviewItems {
			break
		}
	}
	for _, item := range result.Errors {
		quote := strings.TrimSpace(item.Quote)
		correction := strings.TrimSpace(item.Correction)
		explanation := strings.TrimSpace(item.Explanation)
		if quote == "" || correction == "" || explanation == "" ||
			len(quote) > maxReviewField || len(correction) > maxReviewField || len(explanation) > maxReviewField {
			continue
		}
		normalized.Errors = append(normalized.Errors, ReviewError{Quote: quote, Correction: correction, Explanation: explanation})
		if len(normalized.Errors) == maxReviewItems {
			break
		}
	}

	criteriaSpecs := []struct {
		ID    string
		Label string
	}{
		{"grammar", "Грамматика"},
		{"tense", "Согласованность времён"},
		{"vocabulary", "Словарный запас"},
		{"coherence", "Связность речи"},
	}
	provided := make(map[string]ReviewCriterion, len(result.Criteria))
	for _, criterion := range result.Criteria {
		provided[criterion.ID] = criterion
	}
	for _, spec := range criteriaSpecs {
		criterion := ReviewCriterion{ID: spec.ID, Label: spec.Label, Score: nil}
		if candidate, ok := provided[spec.ID]; ok && candidate.Score != nil && *candidate.Score >= 1 && *candidate.Score <= 5 {
			example := strings.TrimSpace(candidate.Example)
			explanation := strings.TrimSpace(candidate.Explanation)
			if example != "" && explanation != "" && len(example) <= maxReviewField && len(explanation) <= maxReviewField && quoteAppearsInUserMessages(history, example) {
				score := *candidate.Score
				criterion.Score = &score
				criterion.Example = example
				criterion.Explanation = explanation
			}
		}
		normalized.Criteria = append(normalized.Criteria, criterion)
	}
	return normalized
}

func quoteAppearsInUserMessages(history []DialogueMessage, quote string) bool {
	for _, message := range history {
		if message.Role == "user" && strings.Contains(message.Text, quote) {
			return true
		}
	}
	return false
}
