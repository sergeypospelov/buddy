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

type fakeReviewAI struct {
	fakeAI
	result    ReviewResult
	reviewErr error
	reviews   [][]DialogueMessage
}

func (f *fakeReviewAI) Review(_ context.Context, history []DialogueMessage) (ReviewResult, error) {
	f.calls = append(f.calls, "review")
	f.reviews = append(f.reviews, append([]DialogueMessage(nil), history...))
	if f.reviewErr != nil {
		return ReviewResult{}, f.reviewErr
	}
	return f.result, nil
}

func newReviewHTTPRequest(body string) *http.Request {
	req := httptest.NewRequest(http.MethodPost, "/v1/review", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	return req
}

func TestReviewReturnsNormalizedResult(t *testing.T) {
	fake := &fakeReviewAI{result: ReviewResult{
		Summary: "  Разбор готов.  ",
		Strengths: []ReviewStrength{
			{Quote: "  I like to practice English  ", Explanation: "  Хорошая фраза.  "},
			{Quote: "  ", Explanation: "без цитаты"},
		},
		Errors: []ReviewError{
			{Quote: " Yesterday I goed to the park ", Correction: " Yesterday I went to the park ", Explanation: " Форма went. "},
			{Quote: "Без исправления", Correction: "", Explanation: "пропуск"},
		},
	}}
	history := `[{"role":"user","text":"I like to practice English. Yesterday I goed to the park."},{"role":"buddy","text":"That sounds great!"}]`
	rr := httptest.NewRecorder()
	newReviewHandler(fake).ServeHTTP(rr, newReviewHTTPRequest(`{"history":`+history+`}`))
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if got := rr.Header().Get("Content-Type"); got != "application/json" {
		t.Fatalf("Content-Type=%q", got)
	}
	var result ReviewResult
	if err := json.Unmarshal(rr.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result.Summary != "Разбор готов." {
		t.Fatalf("summary=%q", result.Summary)
	}
	if len(result.Strengths) != 1 || result.Strengths[0].Quote != "I like to practice English" || result.Strengths[0].Explanation != "Хорошая фраза." {
		t.Fatalf("strengths=%+v", result.Strengths)
	}
	if len(result.Errors) != 1 || result.Errors[0].Quote != "Yesterday I goed to the park" || result.Errors[0].Correction != "Yesterday I went to the park" || result.Errors[0].Explanation != "Форма went." {
		t.Fatalf("errors=%+v", result.Errors)
	}
	if len(fake.reviews) != 1 || len(fake.reviews[0]) != 2 || fake.reviews[0][0].Role != "user" || fake.reviews[0][1].Role != "buddy" {
		t.Fatalf("reviews=%+v", fake.reviews)
	}
	if len(fake.calls) != 1 || fake.calls[0] != "review" {
		t.Fatalf("calls=%v", fake.calls)
	}
}

func TestReviewReturnsEmptyArraysNotNull(t *testing.T) {
	fake := &fakeReviewAI{result: ReviewResult{Summary: "Ошибок нет.", Strengths: []ReviewStrength{{Quote: "Hello", Explanation: "Хорошо."}}}}
	rr := httptest.NewRecorder()
	newReviewHandler(fake).ServeHTTP(rr, newReviewHTTPRequest(`{"history":[{"role":"user","text":"Hello"}]}`))
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if !strings.Contains(rr.Body.String(), `"errors":[]`) {
		t.Fatalf("body=%s", rr.Body.String())
	}
	if strings.Contains(rr.Body.String(), `"errors":null`) || strings.Contains(rr.Body.String(), `"strengths":null`) {
		t.Fatalf("body=%s", rr.Body.String())
	}
}

func TestReviewRejectsInvalidRequestsBeforeAI(t *testing.T) {
	longText := strings.Repeat("a", maxHistoryText+1)
	tooMany := make([]string, 0, maxHistoryMsgs+1)
	for index := 0; index < maxHistoryMsgs+1; index++ {
		role := "user"
		if index%2 == 1 {
			role = "buddy"
		}
		tooMany = append(tooMany, `{"role":"`+role+`","text":"Hello"}`)
	}
	for _, tc := range []struct {
		name       string
		body       string
		wantStatus int
		wantCode   string
	}{
		{"invalid json", `{"history":`, 400, "invalid_request"},
		{"missing history", `{}`, 400, "invalid_request"},
		{"null history", `{"history":null}`, 400, "invalid_request"},
		{"empty history", `{"history":[]}`, 400, "invalid_request"},
		{"trailing json", `{"history":[{"role":"user","text":"Hi"}]} {"x":1}`, 400, "invalid_request"},
		{"bad role", `{"history":[{"role":"system","text":"Hi"}]}`, 400, "invalid_request"},
		{"starts with buddy", `{"history":[{"role":"buddy","text":"Hi"}]}`, 400, "invalid_request"},
		{"alternation broken", `{"history":[{"role":"user","text":"Hi"},{"role":"user","text":"Again"}]}`, 400, "invalid_request"},
		{"empty text", `{"history":[{"role":"user","text":"   "}]}`, 400, "invalid_request"},
		{"too long text", `{"history":[{"role":"user","text":"` + longText + `"}]}`, 400, "invalid_request"},
		{"too many messages", `{"history":[` + strings.Join(tooMany, ",") + `]}`, 400, "invalid_request"},
		{"body too large", `{"history":[{"role":"user","text":"` + strings.Repeat("a", maxReviewBody) + `"}]}`, 413, "request_too_large"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeReviewAI{result: ReviewResult{Summary: "ok"}}
			rr := httptest.NewRecorder()
			newReviewHandler(fake).ServeHTTP(rr, newReviewHTTPRequest(tc.body))
			var got map[string]string
			json.Unmarshal(rr.Body.Bytes(), &got)
			if rr.Code != tc.wantStatus || got["code"] != tc.wantCode {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
			if len(fake.calls) != 0 || len(fake.reviews) != 0 {
				t.Fatalf("AI was called: calls=%v reviews=%+v", fake.calls, fake.reviews)
			}
		})
	}
}

func TestReviewWithoutReviewerReturnsUpstreamError(t *testing.T) {
	for _, ai := range []TurnAI{&fakeAI{}, nil} {
		rr := httptest.NewRecorder()
		newReviewHandler(ai).ServeHTTP(rr, newReviewHTTPRequest(`{"history":[{"role":"user","text":"Hello"}]}`))
		if rr.Code != http.StatusBadGateway || !strings.Contains(rr.Body.String(), `"code":"upstream_error"`) {
			t.Fatalf("ai=%T status=%d body=%s", ai, rr.Code, rr.Body.String())
		}
	}
}

func TestReviewMapsAIErrors(t *testing.T) {
	for _, tc := range []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"rate limit", ErrGroqRateLimit, 429, "rate_limited"},
		{"timeout", context.DeadlineExceeded, 504, "timeout"},
		{"upstream", errors.New("boom"), 502, "upstream_error"},
		{"invalid groq response", ErrGroqResponse, 502, "upstream_error"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeReviewAI{reviewErr: tc.err}
			rr := httptest.NewRecorder()
			newReviewHandler(fake).ServeHTTP(rr, newReviewHTTPRequest(`{"history":[{"role":"user","text":"Hello"}]}`))
			var got map[string]string
			json.Unmarshal(rr.Body.Bytes(), &got)
			if rr.Code != tc.wantStatus || got["code"] != tc.wantCode {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
		})
	}
}

func TestGroqReviewContract(t *testing.T) {
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/openai/v1/chat/completions" {
			t.Errorf("request = %s %s", r.Method, r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer dummy-key" {
			t.Errorf("Authorization=%q", r.Header.Get("Authorization"))
		}
		var payload struct {
			Model    string        `json:"model"`
			Messages []chatMessage `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		if payload.Model != chatModel || len(payload.Messages) != 2 {
			t.Fatalf("payload=%+v", payload)
		}
		if payload.Messages[0].Role != "system" || payload.Messages[1].Role != "user" {
			t.Fatalf("roles=%q,%q", payload.Messages[0].Role, payload.Messages[1].Role)
		}
		for _, clause := range []string{`"summary"`, `"strengths"`, `"errors"`, `"quote"`, `"correction"`, `"explanation"`, "verbatim", "in Russian", "empty errors array", "never invent", "only valid JSON"} {
			if !strings.Contains(payload.Messages[0].Content, clause) {
				t.Errorf("system prompt missing %q: %q", clause, payload.Messages[0].Content)
			}
		}
		userPrompt := payload.Messages[1].Content
		for _, clause := range []string{
			"User: I like to practice English. Yesterday I goed to the park.",
			"Buddy: That sounds great!",
		} {
			if !strings.Contains(userPrompt, clause) {
				t.Errorf("user prompt missing %q: %q", clause, userPrompt)
			}
		}
		content := `{"summary":"Разбор готов.","strengths":[{"quote":"I like to practice English","explanation":"Естественная фраза."}],"errors":[{"quote":"Yesterday I goed to the park","correction":"Yesterday I went to the park","explanation":"Нужна форма went."}]}`
		io.WriteString(w, `{"choices":[{"message":{"content":`+mustJSON(t, content)+`}}]}`)
	}))
	history := []DialogueMessage{
		{Role: "user", Text: "I like to practice English. Yesterday I goed to the park."},
		{Role: "buddy", Text: "That sounds great!"},
	}
	result, err := client.Review(context.Background(), history)
	if err != nil {
		t.Fatal(err)
	}
	if result.Summary != "Разбор готов." || len(result.Strengths) != 1 || len(result.Errors) != 1 {
		t.Fatalf("result=%+v", result)
	}
	if result.Strengths[0].Quote != "I like to practice English" || result.Strengths[0].Explanation != "Естественная фраза." {
		t.Fatalf("strengths=%+v", result.Strengths)
	}
	if result.Errors[0].Quote != "Yesterday I goed to the park" || result.Errors[0].Correction != "Yesterday I went to the park" || result.Errors[0].Explanation != "Нужна форма went." {
		t.Fatalf("errors=%+v", result.Errors)
	}
}

func mustJSON(t *testing.T, value string) string {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func TestGroqReviewParsesAndFiltersContent(t *testing.T) {
	history := []DialogueMessage{{Role: "user", Text: "I like to practice English."}}
	for _, tc := range []struct {
		name       string
		content    string
		wantErr    error
		wantResult func(*testing.T, ReviewResult)
	}{
		{
			name: "fenced json keeps valid quotes and drops hallucinated ones",
			content: "```json\n" + `{"summary":" Итог. ","strengths":[{"quote":"I like to practice English","explanation":"Хорошо."},{"quote":"I love hiking","explanation":"Выдумка."}],"errors":[{"quote":"I goed home","correction":"I went home","explanation":"Выдумка."}]}` + "\n```",
			wantResult: func(t *testing.T, result ReviewResult) {
				if result.Summary != "Итог." || len(result.Strengths) != 1 || len(result.Errors) != 0 || result.Errors == nil {
					t.Fatalf("result=%+v", result)
				}
			},
		},
		{
			name:    "null arrays normalize to empty",
			content: `{"summary":"Нет ошибок.","strengths":null,"errors":null}`,
			wantResult: func(t *testing.T, result ReviewResult) {
				if result.Summary != "Нет ошибок." || result.Strengths == nil || result.Errors == nil || len(result.Strengths) != 0 || len(result.Errors) != 0 {
					t.Fatalf("result=%+v", result)
				}
			},
		},
		{
			name:    "missing summary is rejected",
			content: `{"summary":"","strengths":[],"errors":[]}`,
			wantErr: ErrGroqResponse,
		},
		{
			name:    "invalid json is rejected",
			content: `not json`,
			wantErr: ErrGroqResponse,
		},
		{
			name:    "wrong field type is rejected",
			content: `{"summary":"ok","strengths":"none","errors":[]}`,
			wantErr: ErrGroqResponse,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result, err := parseReviewContent(tc.content, history)
			if tc.wantErr != nil {
				if !errors.Is(err, tc.wantErr) {
					t.Fatalf("err=%v want %v", err, tc.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			tc.wantResult(t, result)
		})
	}
}
