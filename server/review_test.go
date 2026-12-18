package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestReviewReturnsPraiseAndMistakes(t *testing.T) {
	want := Review{
		Praise: ReviewPraise{Quote: "I like coffee", Explanation: "Хорошая простая фраза."},
		Mistakes: []ReviewMistake{{
			Quote: "Yesterday I go to the cafe", Word: "go", Correction: "Yesterday I went to the cafe", Explanation: "Нужно прошедшее время.",
		}},
	}
	fake := &fakeAI{review: want}
	req := httptest.NewRequest(http.MethodPost, "/v1/review", strings.NewReader(`{"history":[{"role":"user","text":"I like coffee"},{"role":"buddy","text":"Nice!"},{"role":"user","text":"Yesterday I go to the cafe"}]}`))
	rr := httptest.NewRecorder()
	newReviewHandler(fake).ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var got Review
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Praise != want.Praise || len(got.Mistakes) != 1 || got.Mistakes[0] != want.Mistakes[0] {
		t.Fatalf("response=%+v", got)
	}
	if len(fake.calls) != 1 || fake.calls[0] != "review" || len(fake.history) != 3 {
		t.Fatalf("fake=%+v", fake)
	}
}

func TestReviewAllowsNoMistakes(t *testing.T) {
	fake := &fakeAI{review: Review{Praise: ReviewPraise{Quote: "I like coffee", Explanation: "Хорошо."}, Mistakes: []ReviewMistake{}}}
	req := httptest.NewRequest(http.MethodPost, "/v1/review", strings.NewReader(`{"history":[{"role":"user","text":"I like coffee"}]}`))
	rr := httptest.NewRecorder()
	newReviewHandler(fake).ServeHTTP(rr, req)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"mistakes":[]`) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
}

func TestReviewRejectsInvalidRequests(t *testing.T) {
	for _, tc := range []struct{ name, body string }{
		{"bad json", `{`},
		{"empty history", `{"history":[]}`},
		{"only buddy", `{"history":[{"role":"buddy","text":"Hello"}]}`},
		{"bad order", `{"history":[{"role":"buddy","text":"Hello"},{"role":"user","text":"Hi"}]}`},
		{"too large", `{"history":[{"role":"user","text":"` + strings.Repeat("a", maxHistoryText+1) + `"}]}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{}
			req := httptest.NewRequest(http.MethodPost, "/v1/review", strings.NewReader(tc.body))
			rr := httptest.NewRecorder()
			newReviewHandler(fake).ServeHTTP(rr, req)
			if rr.Code != http.StatusBadRequest || len(fake.calls) != 0 {
				t.Fatalf("status=%d calls=%v body=%s", rr.Code, fake.calls, rr.Body.String())
			}
		})
	}
}

func TestReviewRequiresCompleteFieldsAndHandlesAIErrors(t *testing.T) {
	for _, tc := range []struct {
		name   string
		review Review
		err    error
		status int
	}{
		{"missing praise", Review{Mistakes: []ReviewMistake{}}, nil, 502},
		{"missing mistake field", Review{Praise: ReviewPraise{Quote: "Hi", Explanation: "Хорошо"}, Mistakes: []ReviewMistake{{Quote: "Hi", Word: "Hi", Correction: "Hi"}}}, nil, 502},
		{"timeout", Review{}, errors.New("ignored"), 502},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{review: tc.review, reviewErr: tc.err}
			req := httptest.NewRequest(http.MethodPost, "/v1/review", strings.NewReader(`{"history":[{"role":"user","text":"Hello"}]}`))
			rr := httptest.NewRecorder()
			newReviewHandler(fake).ServeHTTP(rr, req)
			if rr.Code != tc.status {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
		})
	}
}

func TestReviewUnavailableWithoutAI(t *testing.T) {
	req := httptest.NewRequest(http.MethodPost, "/v1/review", strings.NewReader(`{"history":[{"role":"user","text":"Hello"}]}`))
	rr := httptest.NewRecorder()
	newReviewHandler(nil).ServeHTTP(rr, req)
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
}
