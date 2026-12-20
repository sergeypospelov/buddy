package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type fakeTopicAI struct {
	fakeAI
	question, previous string
	err                error
}

func (f *fakeTopicAI) Topic(_ context.Context, previous string) (string, error) {
	f.previous = previous
	return f.question, f.err
}

func topicRequest(t *testing.T, body string) *http.Request {
	t.Helper()
	return httptest.NewRequest(http.MethodPost, "/v1/topics", strings.NewReader(body))
}

func TestTopicSuccessPassesPreviousQuestion(t *testing.T) {
	ai := &fakeTopicAI{question: "  What do you do for fun?  "}
	rr := httptest.NewRecorder()
	newTopicHandler(ai).ServeHTTP(rr, topicRequest(t, `{"previous":"Where are you from?"}`))
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var got map[string]string
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got["question"] != "What do you do for fun?" || ai.previous != "Where are you from?" {
		t.Fatalf("response=%v previous=%q", got, ai.previous)
	}
	if got := rr.Header().Get("Content-Type"); got != "application/json" {
		t.Errorf("Content-Type = %q", got)
	}
}

type repeatingTopicAI struct {
	fakeAI
	calls int
}

func (r *repeatingTopicAI) Topic(_ context.Context, previous string) (string, error) {
	r.calls++
	if r.calls == 1 {
		return previous, nil
	}
	return "Something new?", nil
}

func TestTopicRetriesARepeatedQuestion(t *testing.T) {
	ai := &repeatingTopicAI{}
	rr := httptest.NewRecorder()
	newTopicHandler(ai).ServeHTTP(rr, topicRequest(t, `{"previous":"Same question?"}`))
	if rr.Code != http.StatusOK || ai.calls != 2 {
		t.Fatalf("status=%d calls=%d body=%s", rr.Code, ai.calls, rr.Body.String())
	}
	var got map[string]string
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got["question"] != "Something new?" {
		t.Fatalf("question = %q", got["question"])
	}
}

func TestTopicAcceptsEmptyBody(t *testing.T) {
	ai := &fakeTopicAI{question: "How was your day?"}
	for _, body := range []string{"", "  ", "{}"} {
		rr := httptest.NewRecorder()
		newTopicHandler(ai).ServeHTTP(rr, topicRequest(t, body))
		if rr.Code != http.StatusOK {
			t.Fatalf("body=%q status=%d", body, rr.Code)
		}
		if ai.previous != "" {
			t.Fatalf("previous = %q, want empty", ai.previous)
		}
	}
}

func TestTopicRejectsInvalidRequestsBeforeAI(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		status     int
	}{
		{"malformed json", `{"previous":`, http.StatusBadRequest},
		{"previous too long", `{"previous":"` + strings.Repeat("x", maxTopicPrevious+1) + `"}`, http.StatusBadRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ai := &fakeTopicAI{question: "never"}
			rr := httptest.NewRecorder()
			newTopicHandler(ai).ServeHTTP(rr, topicRequest(t, tc.body))
			if rr.Code != tc.status {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
			if ai.previous != "" {
				t.Fatalf("AI was called with previous=%q", ai.previous)
			}
		})
	}
}

func TestTopicRequiresTopicAwareAI(t *testing.T) {
	rr := httptest.NewRecorder()
	newTopicHandler(&fakeAI{}).ServeHTTP(rr, topicRequest(t, `{}`))
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
}

func TestTopicMapsAIErrors(t *testing.T) {
	for _, tc := range []struct {
		name   string
		err    error
		status int
	}{
		{"rate limit", ErrGroqRateLimit, http.StatusTooManyRequests},
		{"deadline", context.DeadlineExceeded, http.StatusGatewayTimeout},
		{"upstream", ErrGroqUpstream, http.StatusBadGateway},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ai := &fakeTopicAI{err: tc.err}
			rr := httptest.NewRecorder()
			newTopicHandler(ai).ServeHTTP(rr, topicRequest(t, `{}`))
			if rr.Code != tc.status {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
		})
	}
}

func TestTopicRejectsBlankQuestion(t *testing.T) {
	ai := &fakeTopicAI{question: "   "}
	rr := httptest.NewRecorder()
	newTopicHandler(ai).ServeHTTP(rr, topicRequest(t, `{}`))
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
}

func TestTopicRejectsOtherMethods(t *testing.T) {
	rr := httptest.NewRecorder()
	newMuxWithAI(t.TempDir(), &fakeTopicAI{question: "Hi?"}).ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/v1/topics", nil))
	if rr.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status=%d", rr.Code)
	}
}

func TestGroqTopicContract(t *testing.T) {
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/openai/v1/chat/completions" {
			t.Errorf("path = %q", r.URL.Path)
		}
		var payload struct {
			Model    string `json:"model"`
			Messages []struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		if payload.Model != chatModel || len(payload.Messages) != 2 {
			t.Errorf("payload = %+v", payload)
		}
		if payload.Messages[0].Role != "system" || payload.Messages[1].Role != "user" {
			t.Errorf("roles = %+v", payload.Messages)
		}
		if !strings.Contains(payload.Messages[1].Content, "What did you do last weekend?") {
			t.Errorf("previous question missing from prompt: %q", payload.Messages[1].Content)
		}
		io.WriteString(w, `{"choices":[{"message":{"content":"Where would you like to travel?"}}]}`)
	}))
	got, err := client.Topic(context.Background(), "What did you do last weekend?")
	if err != nil || got != "Where would you like to travel?" {
		t.Fatalf("Topic = %q, %v", got, err)
	}
}

func TestGroqTopicRejectsEmptyChoice(t *testing.T) {
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `{"choices":[]}`)
	}))
	if _, err := client.Topic(context.Background(), ""); !errors.Is(err, ErrGroqResponse) {
		t.Fatalf("error = %v, want ErrGroqResponse", err)
	}
}
