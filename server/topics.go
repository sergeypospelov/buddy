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
	maxTopicBody    = 16 << 10
	maxTopicExclude = 20
	maxTopicLength  = 500
)

type topicAI interface {
	SuggestTopic(context.Context, []string) (string, error)
}

type topicRequest struct {
	Exclude []string `json:"exclude"`
}

func newTopicHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		exclude, err := parseTopicRequest(r)
		if err != nil {
			writeTurnError(w, err)
			return
		}
		suggester, ok := ai.(topicAI)
		if ai == nil || !ok {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		question, err := nextTopic(r.Context(), suggester, exclude)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(struct {
			Question string `json:"question"`
		}{question})
	})
}

func nextTopic(ctx context.Context, suggester topicAI, exclude []string) (string, error) {
	seen := append([]string(nil), exclude...)
	for attempt := 0; attempt < 2; attempt++ {
		question, err := suggester.SuggestTopic(ctx, seen)
		if err != nil {
			return "", err
		}
		question = strings.TrimSpace(question)
		if question == "" {
			return "", ErrGroqResponse
		}
		if len(question) > maxTopicLength {
			return "", ErrGroqResponse
		}
		if !containsString(exclude, question) {
			return question, nil
		}
		seen = append(seen, question)
	}
	return "", ErrGroqResponse
}

func containsString(items []string, target string) bool {
	for _, item := range items {
		if item == target {
			return true
		}
	}
	return false
}

func parseTopicRequest(r *http.Request) ([]string, error) {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxTopicBody+1))
	if err != nil {
		return nil, turnError{"invalid_request", http.StatusBadRequest}
	}
	if len(body) > maxTopicBody {
		return nil, turnError{"request_too_large", http.StatusRequestEntityTooLarge}
	}
	var payload topicRequest
	decoder := json.NewDecoder(strings.NewReader(string(body)))
	if err := decoder.Decode(&payload); err != nil {
		return nil, turnError{"invalid_request", http.StatusBadRequest}
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return nil, turnError{"invalid_request", http.StatusBadRequest}
	}
	if len(payload.Exclude) > maxTopicExclude {
		return nil, turnError{"invalid_request", http.StatusBadRequest}
	}
	exclude := make([]string, 0, len(payload.Exclude))
	for _, question := range payload.Exclude {
		question = strings.TrimSpace(question)
		if question == "" || len(question) > maxTopicLength {
			return nil, turnError{"invalid_request", http.StatusBadRequest}
		}
		exclude = append(exclude, question)
	}
	return exclude, nil
}
