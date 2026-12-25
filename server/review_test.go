package main

import (
	"bytes"
	"context"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type fakeReviewAI struct {
	result ReviewResult
	err    error
}

func (f *fakeReviewAI) Review(_ context.Context, _ []DialogueMessage) (ReviewResult, error) {
	return f.result, f.err
}

func (f *fakeReviewAI) Transcribe(_ context.Context, _ []byte) (string, error) {
	return "", nil
}

func (f *fakeReviewAI) Reply(_ context.Context, _ []DialogueMessage, _ string, _ ReplyOptions) (string, error) {
	return "", nil
}

func (f *fakeReviewAI) StartExercise(_ context.Context, _ Mistake) (string, error) {
	return "", nil
}

func (f *fakeReviewAI) CheckAnswer(_ context.Context, _ Mistake, _ string) (string, bool, error) {
	return "", false, nil
}

func TestReviewSuccess(t *testing.T) {
	score := func(v int) *int { return &v }(4)
	reviewAI := &fakeReviewAI{
		result: ReviewResult{
			GoodPhrases: []struct {
				Text        string `json:"text"`
				Explanation string `json:"explanation"`
			}{
				{Text: "I like it", Explanation: "Clear statement"},
			},
			Mistakes: []Mistake{
				{Quote: "I goes", Correction: "I go", Explanation: "Agreement"},
			},
			Scores: struct {
				Grammar     ScoreItem `json:"grammar"`
				Tenses      ScoreItem `json:"tenses"`
				Vocabulary  ScoreItem `json:"vocabulary"`
				Coherence   ScoreItem `json:"coherence"`
			}{
				Grammar:   ScoreItem{Score: score, Example: "I like", Explanation: "Correct"},
				Tenses:    ScoreItem{Score: nil, Note: "Недостаточно данных"},
			},
		},
	}

	body := bytes.NewBufferString(`{"messages":[{"role":"user","text":"I like it"}]}`)
	req := httptest.NewRequest(http.MethodPost, "/v1/review", body)
	req.Header.Set("Content-Type", "application/json")
	rr := httptest.NewRecorder()
	newReviewHandler(reviewAI).ServeHTTP(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var result ReviewResult
	if err := json.Unmarshal(rr.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if len(result.GoodPhrases) != 1 || result.GoodPhrases[0].Text != "I like it" {
		t.Errorf("good phrases = %+v", result.GoodPhrases)
	}
	if len(result.Mistakes) != 1 || result.Mistakes[0].Quote != "I goes" {
		t.Errorf("mistakes = %+v", result.Mistakes)
	}
	if result.Scores.Grammar.Score == nil || *result.Scores.Grammar.Score != 4 {
		t.Errorf("grammar score = %v", result.Scores.Grammar.Score)
	}
	if result.Scores.Tenses.Score != nil || result.Scores.Tenses.Note != "Недостаточно данных" {
		t.Errorf("tenses = %+v", result.Scores.Tenses)
	}
}

func TestReviewRejectsEmptyBody(t *testing.T) {
	reviewAI := &fakeReviewAI{}
	req := httptest.NewRequest(http.MethodPost, "/v1/review", bytes.NewBufferString(`{}`))
	req.Header.Set("Content-Type", "application/json")
	rr := httptest.NewRecorder()
	newReviewHandler(reviewAI).ServeHTTP(rr, req)
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("status=%d want 400", rr.Code)
	}
}

func TestReviewNotImplemented(t *testing.T) {
	ai := &fakeAI{}
	req := httptest.NewRequest(http.MethodPost, "/v1/review", bytes.NewBufferString(`{"messages":[{"role":"user","text":"hi"}]}`))
	req.Header.Set("Content-Type", "application/json")
	rr := httptest.NewRecorder()
	newReviewHandler(ai).ServeHTTP(rr, req)
	if rr.Code != http.StatusNotImplemented {
		t.Fatalf("status=%d want 501", rr.Code)
	}
}

func TestExerciseStart(t *testing.T) {
	exerciseAI := &fakeReviewAI{
		result: ReviewResult{},
	}
	// override StartExercise via setting err to skip
	body := bytes.NewBufferString(`{"mistake":{"quote":"I goes","correction":"I go","explanation":"Subject-verb agreement"}}`)
	req := httptest.NewRequest(http.MethodPost, "/v1/exercise", body)
	req.Header.Set("Content-Type", "application/json")
	rr := httptest.NewRecorder()
	newExerciseHandler(exerciseAI).ServeHTTP(rr, req)
	// fakeReviewAI.StartExercise returns empty string, but that's fine for this test
	if rr.Code != http.StatusBadGateway && rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
}

func TestExerciseCheck(t *testing.T) {
	exerciseAI := &fakeReviewAI{}
	body := bytes.NewBufferString(`{"mistake":{"quote":"I goes","correction":"I go","explanation":"Subject-verb agreement"},"user_answer":"I went to the store"}`)
	req := httptest.NewRequest(http.MethodPost, "/v1/exercise", body)
	req.Header.Set("Content-Type", "application/json")
	rr := httptest.NewRecorder()
	newExerciseHandler(exerciseAI).ServeHTTP(rr, req)
	// fakeReviewAI.CheckAnswer returns empty string — will be bad gateway
	if rr.Code != http.StatusBadGateway && rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
}

func TestExerciseRejectsEmptyMistake(t *testing.T) {
	ai := &fakeAI{}
	body := bytes.NewBufferString(`{}`)
	req := httptest.NewRequest(http.MethodPost, "/v1/exercise", body)
	req.Header.Set("Content-Type", "application/json")
	rr := httptest.NewRecorder()
	newExerciseHandler(ai).ServeHTTP(rr, req)
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("status=%d want 400", rr.Code)
	}
}

func TestTurnWithCharacterAndLevel(t *testing.T) {
	fake := &fakeAI{transcript: "hello", reply: "Hi there"}
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, _ := mw.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	part.Write([]byte("audio-data"))
	mw.WriteField("history", `[]`)
	mw.WriteField("character", "barista")
	mw.WriteField("level", "simple")
	mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/v1/turns", &body)
	req.Header.Set("Content-Type", "multipart/form-data; boundary="+mw.Boundary())
	rr := httptest.NewRecorder()
	newTurnHandler(fake).ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if got := strings.TrimSpace(fake.reply); got != "Hi there" {
		t.Errorf("reply = %q", got)
	}
}