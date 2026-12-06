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

type fakeReviewer struct {
	fakeAI
	review Review
	err    error
	called bool
}

func (f *fakeReviewer) Review(context.Context, []DialogueMessage, string) (Review, error) {
	f.called = true
	return f.review, f.err
}

func intPtr(v int) *int { return &v }

var longHistory = []DialogueMessage{
	{Role: "user", Text: "Yesterday I go to the park with my sister and we played football."},
	{Role: "buddy", Text: "Sounds fun! Who won?"},
	{Role: "user", Text: "My sister won because she is much faster than me, honestly."},
	{Role: "buddy", Text: "Ha, maybe next time!"},
}

func reviewPost(t *testing.T, ai TurnAI, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/v1/review", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rr := httptest.NewRecorder()
	newReviewHandler(ai).ServeHTTP(rr, req)
	return rr
}

func TestReviewRejectsBadRequests(t *testing.T) {
	for name, body := range map[string]string{
		"not json":     `nope`,
		"no user line": `{"history":[]}`,
		"bad order":    `{"history":[{"role":"buddy","text":"hi"}]}`,
	} {
		t.Run(name, func(t *testing.T) {
			fake := &fakeReviewer{}
			if rr := reviewPost(t, fake, body); rr.Code != http.StatusBadRequest || fake.called {
				t.Fatalf("status=%d called=%v", rr.Code, fake.called)
			}
		})
	}
}

func TestReviewMapsTimeout(t *testing.T) {
	fake := &fakeReviewer{err: context.DeadlineExceeded}
	body, _ := json.Marshal(map[string]any{"history": longHistory})
	if rr := reviewPost(t, fake, string(body)); rr.Code != http.StatusGatewayTimeout {
		t.Fatalf("status=%d", rr.Code)
	}
}

func TestNormalizeReviewDropsInventedQuotes(t *testing.T) {
	raw := Review{
		Highlight: &ReviewHighlight{Quote: "much faster than me", Explanation: "Сравнительная степень."},
		Mistakes: []ReviewMistake{
			{Quote: "I go", Correction: "I went", Explanation: "Past Simple."},
			{Quote: "I has went", Correction: "I went", Explanation: "invented"},
			{Quote: "Who won", Correction: "Who wins", Explanation: "partner line"},
			{Quote: "played football", Correction: "played football", Explanation: "no change"},
		},
	}
	got := normalizeReview(raw, longHistory)
	if got.Highlight == nil || got.Highlight.Quote != "much faster than me" {
		t.Fatalf("highlight = %+v", got.Highlight)
	}
	if len(got.Mistakes) != 1 || got.Mistakes[0].Quote != "I go" {
		t.Fatalf("mistakes = %+v", got.Mistakes)
	}

	none := normalizeReview(Review{Highlight: &ReviewHighlight{Quote: "never said", Explanation: "x"}}, longHistory)
	if none.Highlight != nil || none.Mistakes == nil || len(none.Mistakes) != 0 {
		t.Fatalf("empty review = %+v", none)
	}
}

func TestNormalizeReviewCriteria(t *testing.T) {
	raw := Review{Criteria: []ReviewCriterion{
		{ID: "coherence", Score: intPtr(4), Example: "because she is much faster", Explanation: "Связка because."},
		{ID: "grammar", Score: intPtr(9), Example: "I go to the park", Explanation: "out of range"},
		{ID: "vocabulary", Score: intPtr(3), Example: "invented example", Explanation: "not said"},
	}}
	got := normalizeReview(raw, longHistory)
	if len(got.Criteria) != 4 {
		t.Fatalf("criteria = %+v", got.Criteria)
	}
	for i, id := range reviewCriteria {
		c := got.Criteria[i]
		if c.ID != id {
			t.Fatalf("order: %d = %s", i, c.ID)
		}
		if id == "coherence" {
			if c.Score == nil || *c.Score != 4 || c.Example == "" {
				t.Fatalf("coherence = %+v", c)
			}
		} else if c.Score != nil || c.Example != "" {
			t.Fatalf("%s should be insufficient: %+v", id, c)
		}
	}

	short := []DialogueMessage{{Role: "user", Text: "I like tea."}}
	got = normalizeReview(Review{Criteria: []ReviewCriterion{{ID: "grammar", Score: intPtr(5), Example: "I like tea", Explanation: "ok"}}}, short)
	for _, c := range got.Criteria {
		if c.Score != nil {
			t.Fatalf("short conversation scored: %+v", c)
		}
	}
}

func TestGroqReviewRequestsStrictSchema(t *testing.T) {
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			Messages []struct{ Role, Content string } `json:"messages"`
			Format   struct {
				Type   string `json:"type"`
				Schema struct {
					Strict bool `json:"strict"`
				} `json:"json_schema"`
			} `json:"response_format"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		if payload.Format.Type != "json_schema" || !payload.Format.Schema.Strict || len(payload.Messages) != 2 {
			t.Fatalf("payload = %+v", payload)
		}
		if !strings.Contains(payload.Messages[1].Content, "LEARNER: Yesterday I go") || !strings.Contains(payload.Messages[1].Content, "PARTNER: Sounds fun") {
			t.Fatalf("transcript = %q", payload.Messages[1].Content)
		}
		content, _ := json.Marshal(`{"highlight":null,"mistakes":[{"quote":"I go","correction":"I went","explanation":"x"}],"criteria":[]}`)
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"choices":[{"message":{"content":`+string(content)+`}}]}`)
	}))
	got, err := client.Review(context.Background(), longHistory, "")
	if err != nil || len(got.Mistakes) != 1 || got.Mistakes[0].Correction != "I went" {
		t.Fatalf("Review = %+v, %v", got, err)
	}
}

func TestGroqReviewInvalidJSON(t *testing.T) {
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"choices":[{"message":{"content":"not json"}}]}`)
	}))
	if _, err := client.Review(context.Background(), longHistory, ""); !errors.Is(err, ErrGroqResponse) {
		t.Fatalf("err = %v", err)
	}
}
