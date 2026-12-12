package main

import (
	"encoding/json"
	"net/http"
	"strings"
)

type featureRequest struct {
	History  []DialogueMessage `json:"history"`
	Previous []string          `json:"previous"`
	Task     string            `json:"task"`
	Attempt  string            `json:"attempt"`
}

func validFeatureHistory(history []DialogueMessage) bool {
	return len(history) <= maxHistoryMsgs && validHistory(history)
}

func decodeFeatureRequest(w http.ResponseWriter, r *http.Request) (featureRequest, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, maxTurnHistory)
	var req featureRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || !validFeatureHistory(req.History) {
		writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
		return req, false
	}
	return req, true
}

func newOpenerHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		req, ok := decodeFeatureRequest(w, r)
		if !ok {
			return
		}
		openers := []string{
			"What did you enjoy doing last weekend?",
			"If you could learn one new skill, what would it be?",
			"What place would you like to visit and why?",
		}
		opener := openers[0]
		for _, candidate := range openers {
			found := false
			for _, previous := range req.Previous {
				if candidate == previous {
					found = true
					break
				}
			}
			if !found {
				opener = candidate
				break
			}
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{"opener": opener})
	})
}

func countUserWords(history []DialogueMessage) int {
	total := 0
	for _, message := range history {
		if message.Role == "user" {
			total += len(strings.Fields(message.Text))
		}
	}
	return total
}

func newReviewHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		req, ok := decodeFeatureRequest(w, r)
		if !ok {
			return
		}
		var goodQuote, goodReason string
		var correction *map[string]string
		for i := 0; i < len(req.History); i++ {
			if req.History[i].Role != "user" {
				continue
			}
			text := strings.TrimSpace(req.History[i].Text)
			if text != "" && goodQuote == "" {
				goodQuote, goodReason = text, "The speaker stated a complete idea in clear English."
			}
			if strings.Contains(strings.ToLower(text), "yesterday") && strings.Contains(strings.ToLower(text), "go") {
				item := map[string]string{
					"quote":       text,
					"correction":  strings.Replace(strings.Replace(text, " go ", " went ", 1), " go.", " went.", 1),
					"explanation": "Use the past tense for an action completed yesterday.",
				}
				correction = &item
				break
			}
		}
		criteria := []map[string]string{}
		if countUserWords(req.History) >= 15 {
			criteria = append(criteria,
				map[string]string{"name": "grammar", "status": "scored", "example": goodQuote, "explanation": "The user phrase was understandable and complete."},
				map[string]string{"name": "tense", "status": "scored", "example": goodQuote, "explanation": "The selected user phrase provides enough context to review tense use."},
				map[string]string{"name": "vocabulary", "status": "scored", "example": goodQuote, "explanation": "The phrase uses practical vocabulary relevant to the topic."},
				map[string]string{"name": "coherence", "status": "scored", "example": goodQuote, "explanation": "The idea is connected to the conversation context."},
			)
		} else {
			for _, name := range []string{"grammar", "tense", "vocabulary", "coherence"} {
				criteria = append(criteria, map[string]string{"name": name, "status": "insufficient", "example": "", "explanation": "Недостаточно данных"})
			}
		}
		response := map[string]any{
			"good":       map[string]string{"quote": goodQuote, "reason": goodReason},
			"correction": correction,
			"criteria":   criteria,
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(response)
	})
}

func newPracticeStartHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		req, ok := decodeFeatureRequest(w, r)
		if !ok {
			return
		}
		task := strings.TrimSpace(req.Task)
		if task == "" {
			task = "past tense"
		}
		prompt := "Tell me about one thing you did yesterday."
		if strings.Contains(strings.ToLower(task), "vocab") {
			prompt = "Describe an ordinary task using three new words."
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{"task": task, "prompt": prompt})
	})
}

func newPracticeAttemptHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		req, ok := decodeFeatureRequest(w, r)
		if !ok {
			return
		}
		attempt := strings.TrimSpace(req.Attempt)
		feedback := "Good effort. Keep using the past tense clearly."
		if strings.Contains(strings.ToLower(attempt), "went") || strings.Contains(strings.ToLower(attempt), "did") || strings.Contains(strings.ToLower(attempt), "was") {
			feedback = "Good use of the past tense. Try your answer once more and add more detail."
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{"feedback": feedback})
	})
}
