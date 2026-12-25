package main

import (
	"encoding/json"
	"log"
	"net/http"
)

type Mistake struct {
	Quote       string `json:"quote"`
	Correction  string `json:"correction"`
	Explanation string `json:"explanation"`
}

type ScoreItem struct {
	Score       *int   `json:"score"`
	Example     string `json:"example,omitempty"`
	Explanation string `json:"explanation,omitempty"`
	Note        string `json:"note,omitempty"`
}

type ReviewResult struct {
	GoodPhrases []struct {
		Text        string `json:"text"`
		Explanation string `json:"explanation"`
	} `json:"good_phrases"`
	Mistakes []Mistake `json:"mistakes"`
	Scores   struct {
		Grammar     ScoreItem `json:"grammar"`
		Tenses      ScoreItem `json:"tenses"`
		Vocabulary  ScoreItem `json:"vocabulary"`
		Coherence   ScoreItem `json:"coherence"`
	} `json:"scores"`
}

type reviewRequest struct {
	Messages []DialogueMessage `json:"messages"`
}

func newReviewHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req reviewRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || len(req.Messages) == 0 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			json.NewEncoder(w).Encode(struct{ Code string `json:"code"` }{"invalid_request"})
			return
		}
		reviewAI, ok := ai.(ReviewAI)
		if !ok {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotImplemented)
			json.NewEncoder(w).Encode(struct{ Code string `json:"code"` }{"not_implemented"})
			return
		}
		result, err := reviewAI.Review(r.Context(), req.Messages)
		if err != nil {
			log.Printf("review: %v", err)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadGateway)
			json.NewEncoder(w).Encode(struct{ Code string `json:"code"` }{"upstream_error"})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(result)
	})
}

type exerciseRequest struct {
	Mistake    Mistake `json:"mistake"`
	UserAnswer string  `json:"user_answer,omitempty"`
}

type exerciseStartResponse struct {
	Prompt string `json:"prompt"`
}

type exerciseCheckResponse struct {
	Feedback string `json:"feedback"`
	CanRetry bool   `json:"can_retry"`
}

func newExerciseHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req exerciseRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Mistake.Quote == "" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			json.NewEncoder(w).Encode(struct{ Code string `json:"code"` }{"invalid_request"})
			return
		}
		exerciseAI, ok := ai.(ExerciseAI)
		if !ok {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotImplemented)
			json.NewEncoder(w).Encode(struct{ Code string `json:"code"` }{"not_implemented"})
			return
		}
		if req.UserAnswer == "" {
			prompt, err := exerciseAI.StartExercise(r.Context(), req.Mistake)
			if err != nil {
				log.Printf("exercise start: %v", err)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadGateway)
				json.NewEncoder(w).Encode(struct{ Code string `json:"code"` }{"upstream_error"})
				return
			}
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(exerciseStartResponse{Prompt: prompt})
		} else {
			feedback, canRetry, err := exerciseAI.CheckAnswer(r.Context(), req.Mistake, req.UserAnswer)
			if err != nil {
				log.Printf("exercise check: %v", err)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadGateway)
				json.NewEncoder(w).Encode(struct{ Code string `json:"code"` }{"upstream_error"})
				return
			}
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(exerciseCheckResponse{Feedback: feedback, CanRetry: canRetry})
		}
	})
}