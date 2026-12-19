package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

const maxExerciseBody = 300 << 10

type ExerciseResult struct {
	Title          string `json:"title"`
	Prompt         string `json:"prompt"`
	TargetCategory string `json:"targetCategory"`
	Hint           string `json:"hint"`
}

type ExerciseFeedbackResult struct {
	Feedback string `json:"feedback"`
	Passed   bool   `json:"passed"`
	Suggestion string `json:"suggestion,omitempty"`
}

type exerciseAI interface {
	CreateExercise(context.Context, []DialogueMessage, ReviewError) (ExerciseResult, error)
	ExerciseFeedback(context.Context, ExerciseResult, string) (ExerciseFeedbackResult, error)
}

type exerciseRequest struct {
	History []DialogueMessage `json:"history"`
	Error   ReviewError       `json:"error"`
}

type feedbackRequest struct {
	Exercise ExerciseResult `json:"exercise"`
	Answer   string         `json:"answer"`
}

func newExerciseHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, maxExerciseBody+1))
		if err != nil { writeTurnError(w, turnError{"invalid_request", 400}); return }
		if len(body) > maxExerciseBody { writeTurnError(w, turnError{"request_too_large", 413}); return }
		var payload exerciseRequest
		decoder := json.NewDecoder(strings.NewReader(string(body)))
		if decoder.Decode(&payload) != nil || !trailingJSONDone(decoder) { writeTurnError(w, turnError{"invalid_request", 400}); return }
		if payload.History == nil || !validHistory(payload.History) { writeTurnError(w, turnError{"invalid_request", 400}); return }
		item := payload.Error
		if strings.TrimSpace(item.Quote)=="" || strings.TrimSpace(item.Correction)=="" || strings.TrimSpace(item.Explanation)=="" || len(item.Quote)>maxReviewField || len(item.Correction)>maxReviewField || len(item.Explanation)>maxReviewField || !quoteAppearsInUserMessages(payload.History,item.Quote) { writeTurnError(w, turnError{"invalid_request", 400}); return }
		creator, ok := ai.(exerciseAI)
		if ai == nil || !ok { writeTurnError(w, turnError{"upstream_error", 502}); return }
		result, err := creator.CreateExercise(r.Context(), payload.History, item)
		if err != nil { writeTurnError(w, mapAIError(err)); return }
		result = normalizeExercise(result)
		if result.Title=="" || result.Prompt=="" || result.TargetCategory=="" { writeTurnError(w, turnError{"upstream_error", 502}); return }
		w.Header().Set("Content-Type","application/json")
		json.NewEncoder(w).Encode(result)
	})
}

func newExerciseFeedbackHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, maxExerciseBody+1))
		if err != nil { writeTurnError(w, turnError{"invalid_request",400}); return }
		if len(body)>maxExerciseBody { writeTurnError(w, turnError{"request_too_large",413}); return }
		var payload feedbackRequest
		decoder := json.NewDecoder(strings.NewReader(string(body)))
		if decoder.Decode(&payload)!=nil || !trailingJSONDone(decoder) { writeTurnError(w, turnError{"invalid_request",400}); return }
		if strings.TrimSpace(payload.Answer)=="" || len(payload.Answer)>maxTranscript { writeTurnError(w, turnError{"invalid_request",400}); return }
		exercise := normalizeExercise(payload.Exercise)
		if exercise.Title=="" || exercise.Prompt=="" || exercise.TargetCategory=="" { writeTurnError(w, turnError{"invalid_request",400}); return }
		checker, ok := ai.(exerciseAI)
		if ai==nil || !ok { writeTurnError(w, turnError{"upstream_error",502}); return }
		result, err := checker.ExerciseFeedback(r.Context(), exercise, payload.Answer)
		if err != nil { writeTurnError(w,mapAIError(err)); return }
		result.Feedback=strings.TrimSpace(result.Feedback)
		result.Suggestion=strings.TrimSpace(result.Suggestion)
		if result.Feedback=="" { writeTurnError(w,turnError{"upstream_error",502}); return }
		w.Header().Set("Content-Type","application/json")
		json.NewEncoder(w).Encode(result)
	})
}

func normalizeExercise(result ExerciseResult) ExerciseResult {
	result.Title=strings.TrimSpace(result.Title)
	result.Prompt=strings.TrimSpace(result.Prompt)
	result.TargetCategory=strings.TrimSpace(result.TargetCategory)
	result.Hint=strings.TrimSpace(result.Hint)
	if len(result.Title)>500 { result.Title="" }
	if len(result.Prompt)>1000 { result.Prompt="" }
	if len(result.TargetCategory)>100 { result.TargetCategory="" }
	if len(result.Hint)>1000 { result.Hint="" }
	return result
}

func trailingJSONDone(decoder *json.Decoder) bool { return errors.Is(decoder.Decode(&struct{}{}), io.EOF) }
