package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

const (
	maxTopicBody     = 4 << 10
	maxTopicPrevious = 512
)

// TopicAI proposes a conversation starter for an empty dialogue. The previous
// question is empty on the first request and must not be repeated verbatim.
type TopicAI interface {
	Topic(context.Context, string) (string, error)
}

// TopicContextAI can use remembered facts to offer a relevant topic. Providers
// that only implement Topic keep working.
type TopicContextAI interface {
	TopicWithMemories(context.Context, string, []string) (string, error)
}

func newTopicHandler(ai TurnAI) http.Handler {
	return newTopicHandlerWithStore(ai, nil)
}

// newTopicHandlerWithStore serves POST /v1/topics. It accepts an optional JSON
// body with the previously shown question so the provider can suggest a
// different one, and remembered facts from the signed-in account.
func newTopicHandlerWithStore(ai TurnAI, store *Store) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, maxTopicBody+1))
		if err != nil || len(body) > maxTopicBody {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		var request struct {
			Previous string   `json:"previous"`
			Memories []string `json:"memories"`
		}
		if len(bytes.TrimSpace(body)) != 0 {
			if err := json.Unmarshal(body, &request); err != nil {
				writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
				return
			}
		}
		request.Previous = strings.TrimSpace(request.Previous)
		if len(request.Previous) > maxTopicPrevious || len(request.Memories) > 20 {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		memories := request.Memories
		if user := userFromRequest(store, r); user != nil && user.Settings.Memory {
			memories = memories[:0]
			for _, fact := range store.Memories(user.ID) {
				memories = append(memories, fact.Text)
			}
		}
		topicAI, ok := ai.(TopicAI)
		if !ok {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		ask := func() (string, error) {
			if contextAI, ok := ai.(TopicContextAI); ok {
				return contextAI.TopicWithMemories(r.Context(), request.Previous, memories)
			}
			return topicAI.Topic(r.Context(), request.Previous)
		}
		question, err := ask()
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		question = strings.TrimSpace(question)
		// The provider may ignore the instruction to avoid the previous question.
		// Ask once more so a repeated request always produces a different topic.
		if request.Previous != "" && strings.EqualFold(question, request.Previous) {
			question, err = ask()
			if err != nil {
				writeTurnError(w, mapAIError(err))
				return
			}
			question = strings.TrimSpace(question)
		}
		if question == "" {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(struct {
			Question string `json:"question"`
		}{question})
	})
}
