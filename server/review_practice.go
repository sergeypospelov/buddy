package main

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"unicode/utf8"
)

type practiceCorrection struct {
	Quote       string `json:"quote"`
	Correction  string `json:"correction"`
	Explanation string `json:"explanation"`
}

type practiceAttempt struct {
	Correction practiceCorrection `json:"correction"`
	Prompt     string             `json:"prompt"`
	Answer     string             `json:"answer"`
}

type practiceAI interface {
	CreatePractice(context.Context, practiceCorrection) (string, error)
	CheckPractice(context.Context, practiceAttempt) (string, error)
}

func newPracticeHandler(ai practiceAI, check bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if ai == nil {
			writeTurnError(w, mapAIError(ErrGroqUpstream))
			return
		}
		var request struct {
			Transcripts []string `json:"transcripts"`
			practiceAttempt
		}
		if !readReviewJSON(w, r, &request) {
			return
		}
		item := request.Correction
		answer := strings.TrimSpace(request.Answer)
		prompt := strings.TrimSpace(request.Prompt)
		if !validTranscripts(request.Transcripts) || !validReviewText(item.Quote, maxTranscript) ||
			!slices.ContainsFunc(request.Transcripts, func(text string) bool { return strings.Contains(text, item.Quote) }) ||
			!validReviewText(item.Correction, maxTranscript) || strings.TrimSpace(item.Quote) == strings.TrimSpace(item.Correction) ||
			!validReviewText(item.Explanation, 4000) ||
			(check && (!validReviewText(prompt, 2000) || answer == "" || utf8.RuneCountInString(answer) > 1000)) {
			writeTurnError(w, turnError{"invalid_review_request", http.StatusBadRequest})
			return
		}
		var result string
		var err error
		field, limit := "prompt", 2000
		if check {
			field, limit = "feedback", 8000
			result, err = ai.CheckPractice(r.Context(), practiceAttempt{Correction: item, Prompt: prompt, Answer: answer})
		} else {
			result, err = ai.CreatePractice(r.Context(), item)
		}
		result = strings.TrimSpace(result)
		if err != nil || !validReviewText(result, limit) {
			writeTurnError(w, mapAIError(err))
			return
		}
		writeReviewJSON(w, map[string]string{field: result})
	}
}
