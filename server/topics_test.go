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
	questions []string
	excludes  [][]string
	err       error
}

func (f *fakeTopicAI) SuggestTopic(_ context.Context, exclude []string) (string, error) {
	f.excludes = append(f.excludes, append([]string(nil), exclude...))
	if f.err != nil {
		return "", f.err
	}
	if len(f.questions) == 0 {
		return "", nil
	}
	index := len(f.excludes) - 1
	if index >= len(f.questions) {
		index = len(f.questions) - 1
	}
	return f.questions[index], nil
}

func topicRequestFor(t *testing.T, body string) *http.Request {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/v1/topics", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	return req
}

func TestTopicSuccessPassesExclusions(t *testing.T) {
	ai := &fakeTopicAI{questions: []string{"What makes you smile?"}}
	rr := httptest.NewRecorder()
	newTopicHandler(ai).ServeHTTP(rr, topicRequestFor(t, `{"exclude":["  An old question  "]}`))
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var got map[string]string
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil || got["question"] != "What makes you smile?" {
		t.Fatalf("response=%s err=%v", rr.Body.String(), err)
	}
	if len(ai.excludes) != 1 || len(ai.excludes[0]) != 1 || ai.excludes[0][0] != "An old question" {
		t.Fatalf("excludes=%v", ai.excludes)
	}
}

func TestTopicRetriesWhenAIDuplicatesExcludedQuestion(t *testing.T) {
	ai := &fakeTopicAI{questions: []string{"Old question", "Fresh question"}}
	rr := httptest.NewRecorder()
	newTopicHandler(ai).ServeHTTP(rr, topicRequestFor(t, `{"exclude":["Old question"]}`))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"question":"Fresh question"`) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if len(ai.excludes) != 2 || len(ai.excludes[1]) != 2 || ai.excludes[1][0] != "Old question" || ai.excludes[1][1] != "Old question" {
		t.Fatalf("excludes=%v", ai.excludes)
	}
}

func TestTopicRejectsRepeatedQuestionAndBadResponses(t *testing.T) {
	for _, tc := range []struct {
		name string
		ai   *fakeTopicAI
		code string
	}{
		{"always duplicate", &fakeTopicAI{questions: []string{"Old question"}}, "upstream_error"},
		{"empty", &fakeTopicAI{questions: []string{"  "}}, "upstream_error"},
		{"too long", &fakeTopicAI{questions: []string{strings.Repeat("a", maxTopicLength+1)}}, "upstream_error"},
		{"rate limited", &fakeTopicAI{err: ErrGroqRateLimit}, "rate_limited"},
		{"timeout", &fakeTopicAI{err: context.DeadlineExceeded}, "timeout"},
		{"upstream", &fakeTopicAI{err: ErrGroqUpstream}, "upstream_error"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rr := httptest.NewRecorder()
			newTopicHandler(tc.ai).ServeHTTP(rr, topicRequestFor(t, `{"exclude":["Old question"]}`))
			var got map[string]string
			json.Unmarshal(rr.Body.Bytes(), &got)
			if got["code"] != tc.code {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
			if tc.name == "always duplicate" && len(tc.ai.excludes) != 2 {
				t.Fatalf("attempts=%d", len(tc.ai.excludes))
			}
		})
	}

	rr := httptest.NewRecorder()
	newTopicHandler(&fakeAI{}).ServeHTTP(rr, topicRequestFor(t, `{}`))
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("missing capability status=%d body=%s", rr.Code, rr.Body.String())
	}
}

func TestTopicRejectsMalformedRequestsBeforeAI(t *testing.T) {
	tooMany := make([]string, maxTopicExclude+1)
	for i := range tooMany {
		tooMany[i] = "question"
	}
	tooManyJSON, _ := json.Marshal(topicRequest{Exclude: tooMany})
	tooLongJSON, _ := json.Marshal(topicRequest{Exclude: []string{strings.Repeat("x", maxTopicLength+1)}})
	oversize := `{"exclude":["` + strings.Repeat("x", maxTopicBody) + `"]}`

	for _, tc := range []struct {
		name, body string
		status     int
	}{
		{"bad json", `{`, 400},
		{"trailing json", `{} {}`, 400},
		{"empty exclude", `{"exclude":[""]}`, 400},
		{"too many", string(tooManyJSON), 400},
		{"too long", string(tooLongJSON), 400},
		{"body too large", oversize, 413},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ai := &fakeTopicAI{questions: []string{"Fresh question"}}
			rr := httptest.NewRecorder()
			newTopicHandler(ai).ServeHTTP(rr, topicRequestFor(t, tc.body))
			if rr.Code != tc.status || len(ai.excludes) != 0 {
				t.Fatalf("status=%d calls=%d body=%s", rr.Code, len(ai.excludes), rr.Body.String())
			}
		})
	}
}

func TestGroqSuggestTopicContract(t *testing.T) {
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/openai/v1/chat/completions" {
			t.Errorf("path=%q", r.URL.Path)
		}
		var payload struct {
			Model    string        `json:"model"`
			Messages []chatMessage `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		if payload.Model != chatModel || len(payload.Messages) != 2 || payload.Messages[0].Role != "system" || payload.Messages[1].Role != "user" {
			t.Fatalf("payload=%+v", payload)
		}
		if !strings.Contains(payload.Messages[1].Content, `["Old question"]`) {
			t.Errorf("excluded questions missing: %q", payload.Messages[1].Content)
		}
		io.WriteString(w, `{"choices":[{"message":{"content":"  What makes you smile?  "}}]}`)
	}))
	got, err := client.SuggestTopic(context.Background(), []string{"Old question"})
	if err != nil || got != "What makes you smile?" {
		t.Fatalf("SuggestTopic=%q,%v", got, err)
	}

	noExclusions := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			Messages []chatMessage `json:"messages"`
		}
		json.NewDecoder(r.Body).Decode(&payload)
		if strings.Contains(payload.Messages[1].Content, "excluded") {
			t.Errorf("unexpected exclusions in %q", payload.Messages[1].Content)
		}
		io.WriteString(w, `{"choices":[{"message":{"content":"New question"}}]}`)
	}))
	if _, err := noExclusions.SuggestTopic(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
}

func TestGroqSuggestTopicErrors(t *testing.T) {
	var calls int
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.WriteHeader(http.StatusInternalServerError)
		io.Copy(io.Discard, r.Body)
	}))
	_, err := client.SuggestTopic(context.Background(), nil)
	if !errors.Is(err, ErrGroqUpstream) || calls != 1 {
		t.Fatalf("err=%v calls=%d", err, calls)
	}
}
