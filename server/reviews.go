package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"unicode/utf8"
)

type reviewStrength struct {
	Quote       string `json:"quote"`
	Explanation string `json:"explanation"`
}

type reviewCorrection struct {
	Quote       string                 `json:"quote"`
	Correction  string                 `json:"correction"`
	Explanation string                 `json:"explanation"`
	Anchor      *reviewAnchor          `json:"anchor,omitempty"`
	Audio       []reviewAudioReference `json:"audio,omitempty"`
}

type conversationReview struct {
	Insufficient bool               `json:"insufficient"`
	Strength     *reviewStrength    `json:"strength"`
	Corrections  []reviewCorrection `json:"corrections"`
	Criteria     reviewCriteria     `json:"criteria"`
}

type criterionAssessment struct {
	Score       int    `json:"score"`
	Quote       string `json:"quote"`
	Explanation string `json:"explanation"`
}

type reviewCriteria map[string]*criterionAssessment

var reviewCriterionKeys = [...]string{"grammar", "tenseConsistency", "vocabulary", "coherence"}

type reviewExchange struct {
	Question string `json:"question"`
	Answer   string `json:"answer"`
}

type reviewRequest struct {
	Transcripts []string `json:"transcripts"`
}

type reviewFollowUp struct {
	Transcripts []string           `json:"transcripts"`
	Review      conversationReview `json:"review"`
	Previous    []reviewExchange   `json:"previous"`
	Question    string             `json:"question"`
}

type reviewAI interface {
	Review(context.Context, []string) (conversationReview, error)
	ExplainReview(context.Context, reviewFollowUp) (string, error)
}

func newReviewHandler(ai reviewAI, followUp bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if ai == nil {
			writeTurnError(w, mapAIError(ErrGroqUpstream))
			return
		}
		if followUp {
			var request reviewFollowUp
			if !readReviewJSON(w, r, &request) {
				return
			}
			if !validTranscripts(request.Transcripts) || !request.Review.valid(request.Transcripts) || !request.validQuestion() {
				writeTurnError(w, turnError{"invalid_review_request", http.StatusBadRequest})
				return
			}
			for index := range request.Review.Corrections {
				request.Review.Corrections[index].Audio = nil
				request.Review.Corrections[index].Anchor = nil
			}
			request.Review.normalizeCriteria(request.Transcripts)
			answer, err := ai.ExplainReview(r.Context(), request)
			answer = strings.TrimSpace(answer)
			if err != nil || answer == "" {
				writeTurnError(w, mapAIError(err))
				return
			}
			writeReviewJSON(w, struct {
				Answer string `json:"answer"`
			}{answer})
			return
		}

		var request reviewRequest
		if !readReviewJSON(w, r, &request) {
			return
		}
		if !validTranscripts(request.Transcripts) {
			writeTurnError(w, turnError{"invalid_review_request", http.StatusBadRequest})
			return
		}
		review, err := ai.Review(r.Context(), request.Transcripts)
		if err != nil || !review.valid(request.Transcripts) {
			writeTurnError(w, mapAIError(err))
			return
		}
		for index := range review.Corrections {
			item := &review.Corrections[index]
			item.Audio = item.audioReferences(request.Transcripts)
			item.Anchor = nil
		}
		review.normalizeCriteria(request.Transcripts)
		writeReviewJSON(w, review)
	}
}

func readReviewJSON(w http.ResponseWriter, r *http.Request, target any) bool {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 512<<10))
	decoder.DisallowUnknownFields()
	err := decoder.Decode(target)
	if err == nil {
		err = decoder.Decode(new(any))
		if errors.Is(err, io.EOF) {
			return true
		}
	}
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		writeTurnError(w, turnError{"request_too_large", http.StatusRequestEntityTooLarge})
	} else {
		writeTurnError(w, turnError{"invalid_review_request", http.StatusBadRequest})
	}
	return false
}

func writeReviewJSON(w http.ResponseWriter, result any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	json.NewEncoder(w).Encode(result)
}

func validTranscripts(transcripts []string) bool {
	if len(transcripts) == 0 || len(transcripts) > maxHistoryMsgs/2 {
		return false
	}
	total := 0
	for _, transcript := range transcripts {
		if !validReviewText(transcript, maxTranscript) {
			return false
		}
		total += len(transcript)
	}
	return total <= maxTurnHistory
}

func validReviewText(text string, limit int) bool {
	return strings.TrimSpace(text) != "" && len(text) <= limit
}

func isReviewQuote(quote string, transcripts []string) bool {
	if !validReviewText(quote, maxTranscript) {
		return false
	}
	for _, transcript := range transcripts {
		if strings.Contains(transcript, quote) {
			return true
		}
	}
	return false
}

func (review *conversationReview) normalizeCriteria(transcripts []string) {
	criteria := make(reviewCriteria, len(reviewCriterionKeys))
	for _, key := range reviewCriterionKeys {
		criteria[key] = nil
		item := review.Criteria[key]
		if !review.Insufficient && item != nil && item.Score >= 1 && item.Score <= 5 &&
			isReviewQuote(item.Quote, transcripts) && validReviewText(item.Explanation, 4000) {
			criteria[key] = item
		}
	}
	review.Criteria = criteria
}

func (review conversationReview) valid(transcripts []string) bool {
	if review.Corrections == nil || len(review.Corrections) > 10 {
		return false
	}
	if review.Insufficient {
		return review.Strength == nil && len(review.Corrections) == 0
	}
	if review.Strength == nil || !isReviewQuote(review.Strength.Quote, transcripts) || !validReviewText(review.Strength.Explanation, 4000) {
		return false
	}
	for _, item := range review.Corrections {
		if !isReviewQuote(item.Quote, transcripts) || !validReviewText(item.Correction, maxTranscript) ||
			strings.TrimSpace(item.Quote) == strings.TrimSpace(item.Correction) || !validReviewText(item.Explanation, 4000) {
			return false
		}
	}
	return true
}

func (request reviewFollowUp) validQuestion() bool {
	validQuestion := func(question string) bool {
		return strings.TrimSpace(question) != "" && utf8.RuneCountInString(question) <= 1000
	}
	if !validQuestion(request.Question) || len(request.Previous) > 5 {
		return false
	}
	for _, exchange := range request.Previous {
		if !validQuestion(exchange.Question) || !validReviewText(exchange.Answer, 8000) {
			return false
		}
	}
	return true
}
