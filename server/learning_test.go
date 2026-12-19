package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type learningTransport func(*http.Request) (*http.Response, error)

func (f learningTransport) Do(r *http.Request) (*http.Response, error) { return f(r) }

func TestConversationSettingsAffectProviderPrompt(t *testing.T) {
	prompts := []string{}
	client := NewGroq("test-key")
	client.client = learningTransport(func(r *http.Request) (*http.Response, error) {
		var payload struct {
			Messages []chatMessage `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		prompts = append(prompts, payload.Messages[0].Content)
		if len(payload.Messages) != 4 || payload.Messages[1].Content != "Hello" {
			t.Fatal("history lost after settings changed")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"choices":[{"message":{"content":"Hello there!"}}]}`))}, nil
	})
	history := []DialogueMessage{{Role: "user", Text: "Hello"}, {Role: "buddy", Text: "Hello!"}}
	for _, settings := range []ConversationSettings{{Level: "simple", Partner: "barista"}, {Level: "advanced", Partner: "teacher"}} {
		if _, err := client.ReplyWithSettings(context.Background(), history, "Can we practise?", settings); err != nil {
			t.Fatal(err)
		}
	}
	if len(prompts) != 2 || !strings.Contains(prompts[0], "barista") || !strings.Contains(prompts[0], "everyday vocabulary") ||
		!strings.Contains(prompts[1], "teacher") || !strings.Contains(prompts[1], "varied vocabulary") {
		t.Fatalf("prompts=%v", prompts)
	}
}

type learningFake struct {
	fakeAI
	settings ConversationSettings
	result   Review
	practice PracticeRequest
}

func (f *learningFake) ReplyWithSettings(ctx context.Context, history []DialogueMessage, transcript string, settings ConversationSettings) (string, error) {
	f.settings = settings
	return f.Reply(ctx, history, transcript)
}

func (f *learningFake) Review(_ context.Context, _ []DialogueMessage) (Review, error) {
	return f.result, nil
}

func (f *learningFake) Practice(_ context.Context, request PracticeRequest) (PracticeResult, error) {
	f.practice = request
	return PracticeResult{Prompt: "Different prompt", Feedback: "Use went"}, nil
}

func TestTurnSettings(t *testing.T) {
	for _, tc := range []struct {
		level, partner string
		wantStatus     int
	}{{"advanced", "barista", 200}, {"unknown", "teacher", 400}, {"simple", "unknown", 400}} {
		var body bytes.Buffer
		mw := multipart.NewWriter(&body)
		p, _ := mw.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
		p.Write([]byte("audio"))
		mw.WriteField("history", "[]")
		mw.WriteField("level", tc.level)
		mw.WriteField("partner", tc.partner)
		mw.Close()
		req := httptest.NewRequest(http.MethodPost, "/v1/turns", &body)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		fake := &learningFake{fakeAI: fakeAI{transcript: "Hello", reply: "Hi"}}
		rr := httptest.NewRecorder()
		newTurnHandler(fake).ServeHTTP(rr, req)
		if rr.Code != tc.wantStatus {
			t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
		}
		if rr.Code == 200 && fake.settings != (ConversationSettings{Level: tc.level, Partner: tc.partner}) {
			t.Fatalf("settings=%+v", fake.settings)
		}
		if rr.Code == 400 && len(fake.calls) != 0 {
			t.Fatal("invalid settings reached AI")
		}
	}
}

func TestReviewFiltersUnsupportedQuotes(t *testing.T) {
	quote := "Yesterday I go to school."
	seven := 7
	fake := &learningFake{result: Review{
		Strengths: []Strength{{Quote: "Yesterday", Explanation: "Clear time"}, {Quote: "Made up", Explanation: "Fake"}},
		Issues: []Issue{{Quote: quote, Correction: "Yesterday I went to school.", Explanation: "Past form", Category: "tenses"},
			{Quote: "Assistant text", Correction: "changed", Explanation: "Not user", Category: "grammar"},
			{Quote: quote, Correction: quote, Explanation: "Not a correction", Category: "grammar"}},
		Criteria: []Criterion{{Name: "grammar", Score: &seven, Example: quote, Explanation: "Structure"},
			{Name: "tenses", Score: &seven, Example: "Made up", Explanation: "No evidence"}},
	}}
	rr := httptest.NewRecorder()
	newReviewHandler(fake).ServeHTTP(rr, httptest.NewRequest(http.MethodPost, "/v1/review", strings.NewReader(`{"history":[{"role":"user","text":"`+quote+`"},{"role":"buddy","text":"Assistant text"}]}`)))
	var got Review
	if rr.Code != 200 || json.Unmarshal(rr.Body.Bytes(), &got) != nil {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if len(got.Strengths) != 1 || len(got.Issues) != 1 || len(got.Criteria) != 4 || got.Criteria[0].Score == nil || got.Criteria[1].Score != nil || got.Criteria[2].Score != nil {
		t.Fatalf("review=%+v", got)
	}
}

func TestPracticeUsesSamePromptOnRetry(t *testing.T) {
	fake := &learningFake{}
	rr := httptest.NewRecorder()
	newPracticeHandler(fake).ServeHTTP(rr, httptest.NewRequest(http.MethodPost, "/v1/practice", strings.NewReader(`{"issue":{"quote":"I go yesterday","correction":"I went yesterday","explanation":"Past tense","category":"tenses"},"prompt":"Tell me about yesterday","answer":"I went to school"}`)))
	var got PracticeResult
	if rr.Code != 200 || json.Unmarshal(rr.Body.Bytes(), &got) != nil || got.Prompt != "Tell me about yesterday" || got.Feedback == "" {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if fake.practice.Issue.Category != "tenses" || fake.practice.Answer != "I went to school" || fake.practice.Prompt != got.Prompt {
		t.Fatalf("request=%+v", fake.practice)
	}
}

func TestGroqLearningRequestsJSON(t *testing.T) {
	client := NewGroq("test-key")
	calls := 0
	client.client = learningTransport(func(r *http.Request) (*http.Response, error) {
		calls++
		var payload struct {
			Messages       []chatMessage     `json:"messages"`
			ResponseFormat map[string]string `json:"response_format"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		if r.URL.Path != "/openai/v1/chat/completions" || payload.ResponseFormat["type"] != "json_object" || len(payload.Messages) != 2 {
			t.Fatalf("payload=%+v path=%s", payload, r.URL.Path)
		}
		response := `{"strengths":[{"quote":"Yesterday","explanation":"Clear time"}],"issues":[],"criteria":[]}`
		if calls == 1 {
			if !strings.Contains(payload.Messages[1].Content, "Yesterday I go") {
				t.Fatal("missing user messages")
			}
		} else {
			if !strings.Contains(payload.Messages[1].Content, "I went") || !strings.Contains(payload.Messages[1].Content, "Tell me about yesterday") {
				t.Fatal("missing answer or previous exercise")
			}
			response = `{"prompt":"Tell me about yesterday","feedback":"Good use of went."}`
		}
		body, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"message": map[string]string{"content": response}}}})
		return &http.Response{StatusCode: 200, Body: io.NopCloser(bytes.NewReader(body))}, nil
	})
	review, err := client.Review(context.Background(), []DialogueMessage{{Role: "user", Text: "Yesterday I go."}})
	if err != nil || len(review.Strengths) != 1 || review.Strengths[0].Quote != "Yesterday" {
		t.Fatalf("review=%+v err=%v", review, err)
	}
	practice, err := client.Practice(context.Background(), PracticeRequest{Issue: Issue{Category: "tenses", Quote: "I go", Correction: "I went", Explanation: "Past form"}, Prompt: "Tell me about yesterday", Answer: "I went"})
	if err != nil || practice.Feedback == "" {
		t.Fatalf("practice=%+v err=%v", practice, err)
	}
}
