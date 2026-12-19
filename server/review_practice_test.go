package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPracticeEndpoints(t *testing.T) {
	const base = `"transcripts":["Yesterday I go to the park","Private extra transcript"],"correction":{"quote":"Yesterday I go to the park","correction":"Yesterday I went to the park","explanation":"Нужно прошедшее время."}`
	const attempt = `,"prompt":"Tell me what you did yesterday.","answer":"I went home."`
	for _, tc := range []struct {
		name, path, body, reply, field string
		upstream, status               int
	}{
		{"create", "", base, "Tell me what you did yesterday.", "prompt", 200, 200},
		{"check", "/check", base + attempt, "Прошедшее время использовано верно.", "feedback", 200, 200},
		{"invented quote", "", strings.Replace(base, `"quote":"Yesterday I go to the park"`, `"quote":"I were there"`, 1), "", "", 200, 400},
		{"empty answer", "/check", base + strings.Replace(attempt, "I went home.", " ", 1), "", "", 200, 400},
		{"empty feedback", "/check", base + attempt, " ", "", 200, 502},
		{"provider failure", "", base, "", "", 500, 502},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if tc.status == 400 {
					t.Error("invalid input reached Groq")
				}
				var payload struct {
					Messages []struct{ Content string }
				}
				if err := json.NewDecoder(r.Body).Decode(&payload); err != nil || len(payload.Messages) != 2 {
					t.Errorf("invalid provider request: %v", err)
					w.WriteHeader(500)
					return
				}
				data := payload.Messages[1].Content
				if !strings.Contains(data, "Yesterday I went to the park") || strings.Contains(data, "Private extra transcript") ||
					(tc.path == "/check" && (!strings.Contains(data, "I went home.") || !strings.Contains(data, "Tell me what you did yesterday."))) {
					t.Errorf("unexpected provider data: %s", data)
				}
				w.WriteHeader(tc.upstream)
				json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{
					"message": map[string]string{"content": tc.reply},
				}}})
			}))
			response := httptest.NewRecorder()
			request := httptest.NewRequest(http.MethodPost, "/v1/reviews/practice"+tc.path, strings.NewReader("{"+tc.body+"}"))
			newMuxWithAI(t.TempDir(), client).ServeHTTP(response, request)
			if response.Code != tc.status {
				t.Fatalf("status=%d body=%s", response.Code, response.Body)
			}
			if tc.field != "" {
				var result map[string]string
				if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil || result[tc.field] != tc.reply {
					t.Fatalf("response=%v err=%v", result, err)
				}
			}
		})
	}
}
