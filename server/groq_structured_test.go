package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestGroqReviewUsesStructuredJSON(t *testing.T) {
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/openai/v1/chat/completions" {
			t.Errorf("path = %q", r.URL.Path)
		}
		var payload struct {
			Model          string `json:"model"`
			ResponseFormat struct {
				Type       string `json:"type"`
				JSONSchema struct {
					Name   string `json:"name"`
					Strict bool   `json:"strict"`
				} `json:"json_schema"`
			} `json:"response_format"`
			Messages []struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		if payload.Model != chatModel || payload.ResponseFormat.Type != "json_schema" ||
			payload.ResponseFormat.JSONSchema.Name != "conversation_review" || !payload.ResponseFormat.JSONSchema.Strict {
			t.Errorf("payload = %+v", payload)
		}
		if len(payload.Messages) != 2 || !strings.Contains(payload.Messages[1].Content, "LEARNER: I go to the park") {
			t.Errorf("messages = %+v", payload.Messages)
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"choices":[{"message":{"content":"{\"highlight\":null,\"mistakes\":[],\"criteria\":[]}"}}]}`)
	}))
	review, err := client.Review(context.Background(), []DialogueMessage{{Role: "user", Text: "I go to the park"}}, "What did you do?", ReplyOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if review.Highlight != nil || len(review.Mistakes) != 0 || len(review.Criteria) != 0 {
		t.Fatalf("review = %+v", review)
	}
}

func TestGroqPracticeUsesStructuredJSON(t *testing.T) {
	calls := 0
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.Header().Set("Content-Type", "application/json")
		if calls == 1 {
			io.WriteString(w, `{"choices":[{"message":{"content":"{\"task\":\"Tell me about yesterday.\"}"}}]}`)
			return
		}
		io.WriteString(w, `{"choices":[{"message":{"content":"{\"success\":true,\"feedback\":\"Получилось.\"}"}}]}`)
	}))
	mistake := ReviewMistake{Quote: "I go", Correction: "I went", Explanation: "Past tense."}
	task, err := client.PracticeTask(context.Background(), mistake)
	if err != nil || task != "Tell me about yesterday." {
		t.Fatalf("task=%q err=%v", task, err)
	}
	success, feedback, err := client.PracticeFeedback(context.Background(), mistake, task, "I went yesterday.")
	if err != nil || !success || feedback != "Получилось." {
		t.Fatalf("success=%v feedback=%q err=%v", success, feedback, err)
	}
}
