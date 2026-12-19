package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

const maxReviewBody = 256 << 10

type ReviewCriterion struct {
	Score        string `json:"score"`
	Example      string `json:"example,omitempty"`
	Explanation  string `json:"explanation,omitempty"`
	Insufficient bool   `json:"insufficient"`
}

type ReviewFinding struct {
	Category    string `json:"category"`
	Quote       string `json:"quote"`
	Correction  string `json:"correction"`
	Explanation string `json:"explanation"`
}

type ConversationReview struct {
	HighlightQuote string                     `json:"highlightQuote,omitempty"`
	HighlightNote  string                     `json:"highlightNote,omitempty"`
	Findings       []ReviewFinding            `json:"findings"`
	Criteria       map[string]ReviewCriterion `json:"criteria"`
}

type conversationReviewer interface {
	Review(context.Context, []DialogueMessage) (ConversationReview, error)
	Exercise(context.Context, []DialogueMessage, string, string) (string, error)
}

func newReviewHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			History []DialogueMessage `json:"history"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, maxReviewBody+1)).Decode(&input); err != nil {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		if len(input.History) == 0 || !validHistory(input.History) {
			writeTurnError(w, turnError{"invalid_history", http.StatusBadRequest})
			return
		}
		reviewer, ok := ai.(conversationReviewer)
		if !ok {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		result, err := reviewer.Review(r.Context(), input.History)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		// Do not return an alleged mistake unless its quote appears verbatim in a
		// user turn. This also keeps Buddy from inventing examples on weak evidence.
		var userText strings.Builder
		for _, message := range input.History {
			if message.Role == "user" {
				userText.WriteString(message.Text)
				userText.WriteByte('\n')
			}
		}
		userTurns := userText.String()
		filtered := result.Findings[:0]
		for _, finding := range result.Findings {
			if strings.TrimSpace(finding.Quote) != "" && strings.Contains(userTurns, finding.Quote) && strings.TrimSpace(finding.Correction) != "" && strings.TrimSpace(finding.Explanation) != "" {
				filtered = append(filtered, finding)
			}
		}
		result.Findings = filtered
		if strings.TrimSpace(result.HighlightQuote) == "" || !strings.Contains(userTurns, result.HighlightQuote) {
			result.HighlightQuote, result.HighlightNote = "", ""
		}
		if result.Criteria == nil {
			result.Criteria = make(map[string]ReviewCriterion)
		}
		for _, name := range []string{"grammar", "tense", "vocabulary", "coherence"} {
			criterion := result.Criteria[name]
			if criterion.Insufficient || !validReviewScore(criterion.Score) || strings.TrimSpace(criterion.Example) == "" || !strings.Contains(userTurns, criterion.Example) || strings.TrimSpace(criterion.Explanation) == "" {
				criterion = ReviewCriterion{Insufficient: true}
			}
			result.Criteria[name] = criterion
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(result)
	})
}

func validReviewScore(score string) bool {
	return score == "1" || score == "2" || score == "3" || score == "4" || score == "5"
}

func newExerciseHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			History  []DialogueMessage `json:"history"`
			Category string            `json:"category"`
			Answer   string            `json:"answer"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, maxReviewBody+1)).Decode(&input); err != nil || len(input.History) == 0 || !validHistory(input.History) || strings.TrimSpace(input.Category) == "" || len(input.Category) > 80 || strings.TrimSpace(input.Answer) == "" || len(input.Answer) > maxHistoryText {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		reviewer, ok := ai.(conversationReviewer)
		if !ok {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		feedback, err := reviewer.Exercise(r.Context(), input.History, input.Category, input.Answer)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"feedback": feedback})
	})
}
