package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestReviewEndpoint(t *testing.T) {
	for _, tc := range []struct {
		name, response   string
		upstream, status int
	}{
		{"correction", `{"insufficient":false,"strength":{"quote":"to the park","explanation":"Место названо ясно."},"corrections":[{"quote":"Yesterday I go to the park","correction":"Yesterday I went to the park","explanation":"Это прошедшее время."}]}`, 200, 200},
		{"no errors", `{"insufficient":false,"strength":{"quote":"to the park","explanation":"Место названо ясно."},"corrections":[]}`, 200, 200},
		{"insufficient", `{"insufficient":true,"strength":null,"corrections":[]}`, 200, 200},
		{"invented correction quote", `{"insufficient":false,"strength":{"quote":"to the park","explanation":"Место названо ясно."},"corrections":[{"quote":"I were there","correction":"I was there","explanation":"Согласование."}]}`, 200, 502},
		{"invented strength", `{"insufficient":false,"strength":{"quote":"to the shop","explanation":"Место названо ясно."},"corrections":[]}`, 200, 502},
		{"missing structure", `{}`, 200, 502},
		{"upstream failure", "", 500, 502},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				raw, err := io.ReadAll(r.Body)
				if err != nil || !bytes.Contains(raw, []byte(`"type":"json_object"`)) ||
					!bytes.Contains(raw, []byte("Yesterday I go to the park")) {
					t.Errorf("unexpected provider request: %s (%v)", raw, err)
				}
				w.WriteHeader(tc.upstream)
				json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{
					"message": map[string]string{"content": tc.response},
				}}})
			}))
			response := httptest.NewRecorder()
			request := httptest.NewRequest(http.MethodPost, "/v1/reviews", strings.NewReader(`{"transcripts":["Yesterday I go to the park"]}`))
			newMuxWithAI(t.TempDir(), client).ServeHTTP(response, request)
			if response.Code != tc.status {
				t.Fatalf("status=%d body=%s", response.Code, response.Body)
			}
		})
	}
}

func TestReviewCriteria(t *testing.T) {
	const transcript = "Yesterday I go to the park"
	const assessment = `{"score":3,"quote":"I go","explanation":"Порядок слов верный."}`
	for _, tc := range []struct {
		name        string
		base        string
		criteria    string
		wantGrammar bool
		wantTense   bool
	}{
		{"valid and insufficient", `"strength":{"quote":"to the park","explanation":"Место названо ясно."}`,
			`{"grammar":` + assessment + `,"tenseConsistency":` + assessment + `,"vocabulary":null}`, true, true},
		{"wrong score, wrong type and invented quote", `"strength":{"quote":"to the park","explanation":"Место названо ясно."}`,
			`{"grammar":` + assessment + `,"tenseConsistency":{"score":"3","quote":"I go","explanation":"Время."},"vocabulary":{"score":6,"quote":"to the park","explanation":"Слова."},"coherence":{"score":4,"quote":"I went","explanation":"Связь."}}`, true, false},
		{"malformed criteria object", `"strength":{"quote":"to the park","explanation":"Место названо ясно."}`,
			`[]`, false, false},
		{"globally insufficient", `"insufficient":true,"strength":null`,
			`{"grammar":` + assessment + `}`, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				content := `{` + tc.base + `,"corrections":[],"criteria":` + tc.criteria + `}`
				json.NewEncoder(w).Encode(map[string]any{"choices": []any{
					map[string]any{"message": map[string]string{"content": content}},
				}})
			}))
			response := httptest.NewRecorder()
			request := httptest.NewRequest(http.MethodPost, "/v1/reviews", strings.NewReader(`{"transcripts":["`+transcript+`"]}`))
			newMuxWithAI(t.TempDir(), client).ServeHTTP(response, request)
			var review conversationReview
			if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &review) != nil {
				t.Fatalf("status=%d body=%s", response.Code, response.Body)
			}
			if len(review.Criteria) != len(reviewCriterionKeys) {
				t.Fatalf("missing output criteria: %s", response.Body)
			}
			for _, key := range reviewCriterionKeys {
				item, exists := review.Criteria[key]
				wantScore := (key == "grammar" && tc.wantGrammar) || (key == "tenseConsistency" && tc.wantTense)
				if !exists || (item != nil) != wantScore {
					t.Fatalf("unexpected %s assessment: %s", key, response.Body)
				}
				if item != nil && (item.Score != 3 || item.Quote != "I go" || item.Explanation != "Порядок слов верный.") {
					t.Fatalf("assessment changed: %+v", item)
				}
			}
		})
	}
}

func TestReviewCriteriaFollowUp(t *testing.T) {
	for _, tc := range []struct {
		name     string
		criteria string
	}{
		{"older request", ""},
		{"request with score", `,"criteria":{"grammar":{"score":3,"quote":"I go","explanation":"Порядок слов верный."}}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var payload struct {
					Messages []struct {
						Content string
					}
				}
				var sent reviewFollowUp
				if err := json.NewDecoder(r.Body).Decode(&payload); err != nil || len(payload.Messages) != 2 ||
					json.Unmarshal([]byte(payload.Messages[1].Content), &sent) != nil {
					t.Errorf("unreadable provider request")
				} else if grammar := sent.Review.Criteria["grammar"]; (grammar != nil) != (tc.criteria != "") ||
					(grammar != nil && grammar.Score != 3) {
					t.Errorf("unexpected assessment sent to Groq: %+v", grammar)
				}
				json.NewEncoder(w).Encode(map[string]any{"choices": []any{
					map[string]any{"message": map[string]string{"content": "Пояснение к разбору."}},
				}})
			}))
			body := `{"transcripts":["Yesterday I go"],"review":{"strength":{"quote":"I go","explanation":"Порядок слов верный."},"corrections":[]` +
				tc.criteria + `},"question":"Что с грамматикой?"}`
			response := httptest.NewRecorder()
			request := httptest.NewRequest(http.MethodPost, "/v1/reviews/follow-up", strings.NewReader(body))
			newMuxWithAI(t.TempDir(), client).ServeHTTP(response, request)
			if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), "Пояснение к разбору.") {
				t.Fatalf("status=%d body=%s", response.Code, response.Body)
			}
		})
	}
}
