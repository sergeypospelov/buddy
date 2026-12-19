package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type fakeDifficultyAI struct {
	fakeAI
	difficultyReply string
	difficulties    []string
}

func (f *fakeDifficultyAI) ReplyWithDifficulty(_ context.Context, history []DialogueMessage, transcript, difficulty string) (string, error) {
	f.calls = append(f.calls, "reply_with_difficulty")
	f.difficulties = append(f.difficulties, difficulty)
	f.history = append([]DialogueMessage(nil), history...)
	if f.err != nil {
		return "", f.err
	}
	if transcript != strings.TrimSpace(f.transcript) {
		return "", errors.New("wrong transcript")
	}
	return f.difficultyReply, nil
}

func turnRequestWithDifficulty(t *testing.T, difficultyValues ...string) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, err := mw.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	if err != nil {
		t.Fatal(err)
	}
	part.Write([]byte("current-audio"))
	mw.WriteField("history", `[]`)
	for _, value := range difficultyValues {
		mw.WriteField("difficulty", value)
	}
	mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/v1/turns", &body)
	req.Header.Set("Content-Type", "multipart/form-data; boundary="+mw.Boundary())
	return req
}

func TestTurnDefaultsToSimpleDifficulty(t *testing.T) {
	fake := &fakeDifficultyAI{fakeAI: fakeAI{transcript: "Hello", reply: "unused"}, difficultyReply: "Hi!"}
	rr := httptest.NewRecorder()
	newTurnHandler(fake).ServeHTTP(rr, turnRequestWithDifficulty(t))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"reply":"Hi!"`) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if len(fake.difficulties) != 1 || fake.difficulties[0] != difficultySimple {
		t.Fatalf("difficulties=%v", fake.difficulties)
	}
	if len(fake.calls) != 2 || fake.calls[0] != "transcribe" || fake.calls[1] != "reply_with_difficulty" {
		t.Fatalf("calls=%v", fake.calls)
	}
}

func TestTurnPassesComplexDifficulty(t *testing.T) {
	fake := &fakeDifficultyAI{fakeAI: fakeAI{transcript: "Hello", reply: "unused"}, difficultyReply: "A more elaborate reply"}
	rr := httptest.NewRecorder()
	newTurnHandler(fake).ServeHTTP(rr, turnRequestWithDifficulty(t, difficultyComplex))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"reply":"A more elaborate reply"`) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if len(fake.difficulties) != 1 || fake.difficulties[0] != difficultyComplex {
		t.Fatalf("difficulties=%v", fake.difficulties)
	}
}

func TestTurnRejectsInvalidDifficultyBeforeAI(t *testing.T) {
	for _, tc := range []struct {
		name   string
		values []string
	}{
		{"unknown value", []string{"native"}},
		{"empty value", []string{""}},
		{"whitespace value", []string{"   "}},
		{"duplicate field", []string{difficultySimple, difficultyComplex}},
		{"too long", []string{strings.Repeat("x", maxDifficulty+1)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeDifficultyAI{fakeAI: fakeAI{transcript: "Hello"}, difficultyReply: "Hi!"}
			rr := httptest.NewRecorder()
			newTurnHandler(fake).ServeHTTP(rr, turnRequestWithDifficulty(t, tc.values...))
			var got map[string]string
			json.Unmarshal(rr.Body.Bytes(), &got)
			if rr.Code != http.StatusBadRequest || got["code"] != "invalid_request" {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
			if len(fake.calls) != 0 || len(fake.difficulties) != 0 {
				t.Fatalf("calls=%v difficulties=%v", fake.calls, fake.difficulties)
			}
		})
	}
}

func TestTurnFallsBackToBaseReplyWithoutDifficultySupport(t *testing.T) {
	fake := &fakeAI{transcript: "Hello", reply: "Hi there"}
	rr := httptest.NewRecorder()
	newTurnHandler(fake).ServeHTTP(rr, turnRequestWithDifficulty(t, difficultyComplex))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"reply":"Hi there"`) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if len(fake.calls) != 2 || fake.calls[0] != "transcribe" || fake.calls[1] != "reply" {
		t.Fatalf("calls=%v", fake.calls)
	}
}

func TestGroqReplyWithDifficultyPrompts(t *testing.T) {
	var prompts []string
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/openai/v1/chat/completions" {
			t.Errorf("path = %q", r.URL.Path)
		}
		var payload struct {
			Model    string        `json:"model"`
			Messages []chatMessage `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		if payload.Model != chatModel || len(payload.Messages) != 4 {
			t.Errorf("payload = %+v", payload)
		}
		wantRoles := []string{"system", "user", "assistant", "user"}
		for i, want := range wantRoles {
			if payload.Messages[i].Role != want {
				t.Errorf("role %d = %q", i, payload.Messages[i].Role)
			}
		}
		if payload.Messages[3].Content != "Pasta." {
			t.Errorf("transcript = %q", payload.Messages[3].Content)
		}
		prompts = append(prompts, payload.Messages[0].Content)
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"choices":[{"message":{"content":"Nice!"}}]}`)
	}))
	history := []DialogueMessage{{Role: "user", Text: "I cook."}, {Role: "buddy", Text: "What do you cook?"}}
	for _, difficulty := range []string{difficultySimple, difficultyComplex} {
		got, err := client.ReplyWithDifficulty(context.Background(), history, "Pasta.", difficulty)
		if err != nil || got != "Nice!" {
			t.Fatalf("ReplyWithDifficulty(%s) = %q, %v", difficulty, got, err)
		}
	}
	if got, err := client.Reply(context.Background(), history, "Pasta."); err != nil || got != "Nice!" {
		t.Fatalf("Reply = %q, %v", got, err)
	}
	if len(prompts) != 3 {
		t.Fatalf("prompts=%d", len(prompts))
	}
	if !strings.Contains(prompts[0], "short sentences") || !strings.Contains(prompts[0], "everyday vocabulary") || strings.Contains(prompts[0], "rich, varied") {
		t.Errorf("simple prompt = %q", prompts[0])
	}
	if !strings.Contains(prompts[1], "rich, varied vocabulary") || strings.Contains(prompts[1], "short sentences") {
		t.Errorf("complex prompt = %q", prompts[1])
	}
	if prompts[2] != prompts[0] {
		t.Errorf("Reply should use the simple prompt: %q vs %q", prompts[2], prompts[0])
	}
	for _, prompt := range prompts[:2] {
		if strings.Contains(prompt, "grammar mistake") || !strings.Contains(prompt, "Do not correct") {
			t.Errorf("prompt must preserve no-corrections rule: %q", prompt)
		}
	}
}
