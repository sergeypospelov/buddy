package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func featureRequestBody(t *testing.T, value any) *http.Request {
	t.Helper()
	body, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/v1/feature", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	return req
}

func TestOpenerDoesNotRepeatPrevious(t *testing.T) {
	req := featureRequestBody(t, map[string]any{
		"history":  []DialogueMessage{},
		"previous": []string{"What did you enjoy doing last weekend?"},
	})
	rr := httptest.NewRecorder()
	newOpenerHandler().ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d", rr.Code)
	}
	var got map[string]string
	json.Unmarshal(rr.Body.Bytes(), &got)
	if got["opener"] == "" || got["opener"] == "What did you enjoy doing last weekend?" {
		t.Fatalf("opener=%q", got["opener"])
	}
}

func TestReviewGroundingAndInsufficientData(t *testing.T) {
	req := featureRequestBody(t, map[string]any{"history": []DialogueMessage{{Role: "user", Text: "I walked yesterday."}}})
	rr := httptest.NewRecorder()
	newReviewHandler().ServeHTTP(rr, req)
	var got struct {
		Good       map[string]string   `json:"good"`
		Correction *map[string]string  `json:"correction"`
		Criteria   []map[string]string `json:"criteria"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Good["quote"] != "I walked yesterday." {
		t.Fatalf("good=%v", got.Good)
	}
	if len(got.Criteria) != 4 {
		t.Fatalf("criteria=%v", got.Criteria)
	}
	for _, criterion := range got.Criteria {
		if criterion["status"] != "insufficient" || criterion["explanation"] != "Недостаточно данных" {
			t.Fatalf("criterion=%v", criterion)
		}
	}
}

func TestPracticeRepeatAttempt(t *testing.T) {
	req := featureRequestBody(t, map[string]any{"history": []DialogueMessage{}, "task": "past tense", "attempt": "I went to the park yesterday."})
	rr := httptest.NewRecorder()
	newPracticeAttemptHandler().ServeHTTP(rr, req)
	var got map[string]string
	json.Unmarshal(rr.Body.Bytes(), &got)
	if got["feedback"] == "" {
		t.Fatal("missing feedback")
	}
}
