package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestAppStateAccountMemoryAndConversationIsolation(t *testing.T) {
	path := t.TempDir() + "/state.json"
	t.Setenv("BUDDY_STATE_FILE", path)
	state := newAppState()

	first := state.login("google", "First")
	second := state.login("demo", "Second")
	sameFirst := state.login("google", "First")
	if sameFirst.ID != first.ID {
		t.Fatal("same provider and name did not restore the account")
	}

	state.setMemory(first.ID, "hiking")
	if got := state.memory(first.ID); len(got) != 1 || got[0].Text != "hiking" {
		t.Fatalf("memory = %+v", got)
	}
	if got := state.memory(second.ID); len(got) != 0 {
		t.Fatalf("second account saw first memory: %+v", got)
	}

	conversationID := state.addTurn(first.ID, "", "I enjoy hiking", "Nice!", "base64-audio")
	conversations := state.conversations(first.ID)
	if len(conversations) != 1 || conversations[0].ID != conversationID {
		t.Fatalf("conversations = %+v", conversations)
	}
	if got := state.conversations(second.ID); len(got) != 0 {
		t.Fatalf("second account saw first conversation: %+v", got)
	}
	if !state.deleteConversation(first.ID, conversationID) {
		t.Fatal("conversation was not deleted")
	}
	if len(state.conversations(first.ID)) != 0 {
		t.Fatal("deleted conversation remains visible")
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("state file was not persisted: %v", err)
	}
}

func TestAppStateReviewStats(t *testing.T) {
	path := t.TempDir() + "/state.json"
	t.Setenv("BUDDY_STATE_FILE", path)
	state := newAppState()
	account := state.login("google", "Learner")
	conversationID := state.addTurn(account.ID, "", "I go to London yesterday", "How was it?", "")
	state.addReview(Review{
		ConversationID: conversationID,
		AccountID:      account.ID,
		Success:        "Clear idea",
		Error:          &ReviewedError{Quote: "I go", Correction: "I went", Explanation: "Past Simple", Category: "past_tense"},
		Criteria:       map[string]string{"Времена": "Past Simple"},
		WordCount:      100,
	})
	stats := state.stats(account.ID)
	categories := stats["categories"].(map[string]int)
	if categories["past_tense"] != 1 {
		t.Fatalf("stats = %+v", stats)
	}
	per100 := stats["per100Words"].(map[string]float64)
	if per100["past_tense"] != 1 {
		t.Fatalf("per100 = %v", per100)
	}
}

func TestExerciseAnswerFeedback(t *testing.T) {
	state := newAppState()
	account := state.login("demo", "Exercise")
	mux := http.NewServeMux()
	registerStateRoutes(mux, state)
	body := bytes.NewBufferString(`{"category":"past_tense","answer":"I walked in the park yesterday"}`)
	request := httptest.NewRequest(http.MethodPost, "/v1/exercise", body)
	request.Header.Set("Authorization", "Bearer "+account.ID)
	response := httptest.NewRecorder()
	mux.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d", response.Code)
	}
	var result struct {
		Feedback string `json:"feedback"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(result.Feedback, "Хорошая попытка") {
		t.Fatalf("feedback = %q", result.Feedback)
	}
}
