package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func optionTurnRequest(t *testing.T, fields map[string]string) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, err := mw.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	if err != nil {
		t.Fatal(err)
	}
	part.Write([]byte("audio"))
	mw.WriteField("history", `[]`)
	for name, value := range fields {
		mw.WriteField(name, value)
	}
	mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/v1/turns", &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	return req
}

func TestTurnOptionsReachReply(t *testing.T) {
	for _, tc := range []struct {
		name   string
		fields map[string]string
		want   ReplyOptions
	}{
		{"defaults", nil, ReplyOptions{Partner: "buddy", Level: "simple"}},
		{"all set", map[string]string{"partner": "barista", "level": "advanced", "opener": " What did you do last weekend? "}, ReplyOptions{Partner: "barista", Level: "advanced", Opener: "What did you do last weekend?"}},
		{"teacher", map[string]string{"partner": "teacher"}, ReplyOptions{Partner: "teacher", Level: "simple"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{transcript: "hello", reply: "hi"}
			rr := httptest.NewRecorder()
			newTurnHandler(fake).ServeHTTP(rr, optionTurnRequest(t, tc.fields))
			if rr.Code != http.StatusOK {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
			if fake.opts != tc.want {
				t.Fatalf("opts=%+v want %+v", fake.opts, tc.want)
			}
		})
	}
}

func TestTurnRejectsUnknownOptions(t *testing.T) {
	for name, fields := range map[string]map[string]string{
		"unknown partner": {"partner": "pirate"},
		"unknown level":   {"level": "expert"},
		"long opener":     {"opener": strings.Repeat("a", maxOpenerText+1)},
	} {
		t.Run(name, func(t *testing.T) {
			fake := &fakeAI{transcript: "hello", reply: "hi"}
			rr := httptest.NewRecorder()
			newTurnHandler(fake).ServeHTTP(rr, optionTurnRequest(t, fields))
			if rr.Code != http.StatusBadRequest || len(fake.calls) != 0 {
				t.Fatalf("status=%d calls=%v", rr.Code, fake.calls)
			}
		})
	}
}

func TestSystemPromptCombinesPartnerLevelAndNoCorrection(t *testing.T) {
	for _, partner := range []string{"buddy", "barista", "teacher"} {
		for _, level := range []string{"simple", "advanced"} {
			prompt := systemPrompt(ReplyOptions{Partner: partner, Level: level})
			if !strings.HasPrefix(prompt, partnerPrompts[partner]) || !strings.Contains(prompt, levelPrompts[level]) || !strings.HasSuffix(prompt, noCorrectionRule) {
				t.Errorf("%s/%s prompt = %q", partner, level, prompt)
			}
		}
	}
	if !strings.Contains(systemPrompt(ReplyOptions{Partner: "barista"}), "barista") || !strings.Contains(systemPrompt(ReplyOptions{Partner: "teacher"}), "teacher") {
		t.Fatal("partner roles are not distinct")
	}
	if systemPrompt(ReplyOptions{Level: "simple"}) == systemPrompt(ReplyOptions{Level: "advanced"}) {
		t.Fatal("levels produce the same prompt")
	}
}

func TestGroqReplySendsRoleLevelAndOpener(t *testing.T) {
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			Messages []struct{ Role, Content string } `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		got := payload.Messages
		if len(got) != 3 || got[0].Role != "system" || got[1].Role != "assistant" || got[2].Role != "user" {
			t.Fatalf("messages = %+v", got)
		}
		if got[0].Content != systemPrompt(ReplyOptions{Partner: "teacher", Level: "advanced"}) || got[1].Content != "What is your favourite food?" {
			t.Fatalf("messages = %+v", got)
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"choices":[{"message":{"content":"Pizza!"}}]}`)
	}))
	got, err := client.Reply(context.Background(), nil, "Pizza.", ReplyOptions{Partner: "teacher", Level: "advanced", Opener: "What is your favourite food?"})
	if err != nil || got != "Pizza!" {
		t.Fatalf("Reply = %q, %v", got, err)
	}
}
