package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type fakeReviewer struct {
	fakeAI
	review     Review
	err        error
	gotHistory []DialogueMessage
	gotOpener  string
}

func (f *fakeReviewer) Review(_ context.Context, history []DialogueMessage, opener string, _ ReplyOptions) (Review, error) {
	f.gotHistory = append([]DialogueMessage(nil), history...)
	f.gotOpener = opener
	return f.review, f.err
}

func reviewBody(t *testing.T, history []DialogueMessage, opener string) string {
	t.Helper()
	data, err := json.Marshal(map[string]any{"history": history, "opener": opener})
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func reviewRequestFor(body string) *http.Request {
	req := httptest.NewRequest(http.MethodPost, "/v1/review", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	return req
}

func TestReviewNormalizationDropsInventedQuotes(t *testing.T) {
	score := 5
	low := 6
	raw := Review{
		Highlight: &ReviewHighlight{Quote: "yesterday i go to the park", Explanation: "Понятная фраза."},
		Mistakes: []ReviewMistake{
			{Quote: "I go", Correction: "I went", Explanation: "Нужно прошедшее время."},
			{Quote: "I go", Correction: "I went", Explanation: "Дубликат."},
			{Quote: "invented words", Correction: "invented", Explanation: "Выдумка."},
			{Quote: "I go", Correction: "I go", Explanation: "Не исправление."},
		},
		Criteria: []ReviewCriterion{
			{ID: "grammar", Score: &score, Example: "yesterday i go to the park", Explanation: "Понятная структура."},
			{ID: "tense_consistency", Score: &low, Example: "I go", Explanation: "Оценка вне диапазона."},
			{ID: "vocabulary", Score: &score, Example: "not said here", Explanation: "Придуманный пример."},
		},
	}
	history := []DialogueMessage{{Role: "user", Text: "Yesterday I go to the park with my friends and we eat sandwiches and drink tea together"}, {Role: "buddy", Text: "Nice."}}
	got := normalizeReview(raw, history)
	if got.Highlight == nil || got.Highlight.Quote != "Yesterday I go to the park" {
		t.Fatalf("highlight = %+v", got.Highlight)
	}
	if len(got.Mistakes) != 1 || got.Mistakes[0].Quote != "I go" || got.Mistakes[0].Correction != "I went" {
		t.Fatalf("mistakes = %+v", got.Mistakes)
	}
	if len(got.Criteria) != 4 {
		t.Fatalf("criteria = %+v", got.Criteria)
	}
	if got.Criteria[0].Score == nil || *got.Criteria[0].Score != 5 || got.Criteria[0].Example != "Yesterday I go to the park" {
		t.Errorf("grammar = %+v", got.Criteria[0])
	}
	for _, criterion := range got.Criteria[1:] {
		if criterion.Score != nil || criterion.Example != "" {
			t.Errorf("criterion %q should be insufficient: %+v", criterion.ID, criterion)
		}
	}
}

func TestReviewRequiresEnoughDataForScores(t *testing.T) {
	score := 4
	raw := Review{Criteria: []ReviewCriterion{{ID: "grammar", Score: &score, Example: "I like tea", Explanation: "Короткая фраза."}}}
	got := normalizeReview(raw, []DialogueMessage{{Role: "user", Text: "I like tea"}})
	for _, criterion := range got.Criteria {
		if criterion.Score != nil {
			t.Fatalf("short conversation was scored: %+v", criterion)
		}
	}
}

func TestReviewHandlerValidatesAndForwards(t *testing.T) {
	reviewer := &fakeReviewer{}
	history := []DialogueMessage{{Role: "user", Text: "Yesterday I go to the park with my friends and we eat sandwiches and drink tea together"}, {Role: "buddy", Text: "Nice."}}
	rr := httptest.NewRecorder()
	newReviewHandler(reviewer).ServeHTTP(rr, reviewRequestFor(reviewBody(t, history, "What did you do?")))
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if len(reviewer.gotHistory) != 2 || reviewer.gotOpener != "What did you do?" {
		t.Fatalf("forwarded history=%v opener=%q", reviewer.gotHistory, reviewer.gotOpener)
	}
	var got Review
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Criteria) != 4 {
		t.Fatalf("criteria = %+v", got.Criteria)
	}

	for _, body := range []string{
		reviewBody(t, nil, ""),
		reviewBody(t, []DialogueMessage{{Role: "buddy", Text: "Not a user turn"}}, ""),
		`{"history": "not an array"}`,
	} {
		rr = httptest.NewRecorder()
		newReviewHandler(reviewer).ServeHTTP(rr, reviewRequestFor(body))
		if rr.Code != http.StatusBadRequest {
			t.Fatalf("body %s: status=%d", body, rr.Code)
		}
	}
}

func TestFindUserQuoteUsesLearnerCharacters(t *testing.T) {
	quote, ok := findUserQuote([]string{"Yesterday I GO to the park."}, "yesterday i go")
	if !ok || quote != "Yesterday I GO" {
		t.Fatalf("quote=%q ok=%v", quote, ok)
	}
	if _, ok := findUserQuote([]string{"Hello"}, "invented"); ok {
		t.Fatal("invented quote was accepted")
	}
}

func TestReviewStrategyErrorsAreMapped(t *testing.T) {
	reviewer := &fakeReviewer{err: context.DeadlineExceeded}
	history := []DialogueMessage{{Role: "user", Text: "Hello there my friend"}}
	rr := httptest.NewRecorder()
	newReviewHandler(reviewer).ServeHTTP(rr, reviewRequestFor(reviewBody(t, history, "")))
	if rr.Code != http.StatusGatewayTimeout {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if !bytes.Contains(rr.Body.Bytes(), []byte(`"code":"timeout"`)) {
		t.Fatalf("body=%s", rr.Body.String())
	}
}
