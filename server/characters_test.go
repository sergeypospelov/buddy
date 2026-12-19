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

type fakeOptionsAI struct {
	fakeAI
	optionsReply string
	options      []replyOptions
}

func (f *fakeOptionsAI) ReplyWithOptions(_ context.Context, history []DialogueMessage, transcript string, options replyOptions) (string, error) {
	f.calls = append(f.calls, "reply_with_options")
	f.options = append(f.options, options)
	f.history = append([]DialogueMessage(nil), history...)
	if f.err != nil {
		return "", f.err
	}
	if transcript != strings.TrimSpace(f.transcript) {
		return "", errors.New("wrong transcript")
	}
	return f.optionsReply, nil
}

func characterTurnRequest(t *testing.T, fields ...string) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, err := mw.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	if err != nil {
		t.Fatal(err)
	}
	part.Write([]byte("current-audio"))
	mw.WriteField("history", `[]`)
	for index := 0; index+1 < len(fields); index += 2 {
		if err := mw.WriteField(fields[index], fields[index+1]); err != nil {
			t.Fatal(err)
		}
	}
	mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/v1/turns", &body)
	req.Header.Set("Content-Type", "multipart/form-data; boundary="+mw.Boundary())
	return req
}

func TestTurnDefaultsToTeacherCharacter(t *testing.T) {
	fake := &fakeOptionsAI{fakeAI: fakeAI{transcript: "Hello", reply: "unused"}, optionsReply: "Hi!"}
	rr := httptest.NewRecorder()
	newTurnHandler(fake).ServeHTTP(rr, characterTurnRequest(t))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"reply":"Hi!"`) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if len(fake.options) != 1 || fake.options[0].Character != characterTeacher || fake.options[0].Difficulty != difficultySimple {
		t.Fatalf("options=%+v", fake.options)
	}
	if len(fake.calls) != 2 || fake.calls[0] != "transcribe" || fake.calls[1] != "reply_with_options" {
		t.Fatalf("calls=%v", fake.calls)
	}
}

func TestTurnPassesCharacterAndDifficultyOptions(t *testing.T) {
	fake := &fakeOptionsAI{fakeAI: fakeAI{transcript: "Hello", reply: "unused"}, optionsReply: "Welcome!"}
	rr := httptest.NewRecorder()
	newTurnHandler(fake).ServeHTTP(rr, characterTurnRequest(t, "character", characterBarista, "difficulty", difficultyComplex))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"reply":"Welcome!"`) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if len(fake.options) != 1 || fake.options[0].Character != characterBarista || fake.options[0].Difficulty != difficultyComplex {
		t.Fatalf("options=%+v", fake.options)
	}
}

func TestTurnRejectsInvalidCharacterBeforeAI(t *testing.T) {
	for _, tc := range []struct {
		name   string
		fields []string
	}{
		{"unknown value", []string{"character", "guide"}},
		{"empty value", []string{"character", ""}},
		{"whitespace value", []string{"character", "   "}},
		{"duplicate field", []string{"character", characterTeacher, "character", characterBarista}},
		{"too long", []string{"character", strings.Repeat("x", maxCharacter+1)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeOptionsAI{fakeAI: fakeAI{transcript: "Hello"}, optionsReply: "Hi!"}
			rr := httptest.NewRecorder()
			newTurnHandler(fake).ServeHTTP(rr, characterTurnRequest(t, tc.fields...))
			var got map[string]string
			json.Unmarshal(rr.Body.Bytes(), &got)
			if rr.Code != http.StatusBadRequest || got["code"] != "invalid_request" {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
			if len(fake.calls) != 0 || len(fake.options) != 0 {
				t.Fatalf("calls=%v options=%+v", fake.calls, fake.options)
			}
		})
	}
}

func TestGroqReplyWithOptionsCharacterPrompts(t *testing.T) {
	var prompts []string
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
		if payload.Messages[3].Content != "Let's practise ordering coffee" {
			t.Errorf("transcript = %q", payload.Messages[3].Content)
		}
		prompts = append(prompts, payload.Messages[0].Content)
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"choices":[{"message":{"content":"Sure!"}}]}`)
	}))
	history := []DialogueMessage{{Role: "user", Text: "Hello"}, {Role: "buddy", Text: "Hi! How are you?"}}
	transcript := "Let's practise ordering coffee"
	cases := []replyOptions{
		{Difficulty: difficultySimple, Character: characterTeacher},
		{Difficulty: difficultySimple, Character: characterBarista},
		{Difficulty: difficultyComplex, Character: characterBarista},
	}
	for _, options := range cases {
		got, err := client.ReplyWithOptions(context.Background(), history, transcript, options)
		if err != nil || got != "Sure!" {
			t.Fatalf("ReplyWithOptions(%+v) = %q, %v", options, got, err)
		}
	}
	if got, err := client.Reply(context.Background(), history, transcript); err != nil || got != "Sure!" {
		t.Fatalf("Reply = %q, %v", got, err)
	}
	if len(prompts) != 4 {
		t.Fatalf("prompts=%d", len(prompts))
	}
	teacher, barista, baristaComplex, replyDefault := prompts[0], prompts[1], prompts[2], prompts[3]
	if !strings.Contains(teacher, "Emma") || !strings.Contains(teacher, "teacher") || strings.Contains(teacher, "Marco") || strings.Contains(teacher, "barista") {
		t.Errorf("teacher prompt = %q", teacher)
	}
	if !strings.Contains(teacher, "work on useful phrases") || !strings.Contains(teacher, "short sentences") || !strings.Contains(teacher, "everyday vocabulary") {
		t.Errorf("teacher prompt is missing role/difficulty guidance: %q", teacher)
	}
	if !strings.Contains(barista, "Marco") || !strings.Contains(barista, "barista") || !strings.Contains(barista, "Buddy Café") || !strings.Contains(barista, "take orders") || strings.Contains(barista, "Emma") {
		t.Errorf("barista prompt = %q", barista)
	}
	if !strings.Contains(baristaComplex, "rich, varied vocabulary") || !strings.Contains(baristaComplex, "Marco") {
		t.Errorf("barista complex prompt = %q", baristaComplex)
	}
	if replyDefault != teacher {
		t.Errorf("Reply should use the simple teacher prompt: %q vs %q", replyDefault, teacher)
	}
	for _, prompt := range prompts {
		if !strings.Contains(prompt, "Do not correct") {
			t.Errorf("prompt must preserve no-corrections rule: %q", prompt)
		}
	}
}
