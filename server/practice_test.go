package main

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"
)

type practiceStub struct {
	transcriptions int
	replies        int
	prompt         string
}

func (s *practiceStub) Transcribe(context.Context, []byte) (string, error) {
	s.transcriptions++
	return "Coffee please", nil
}

func (s *practiceStub) Reply(ctx context.Context, history []DialogueMessage, text string) (string, error) {
	s.replies++
	s.prompt, _ = ctx.Value(conversationPrompt{}).(string)
	return "What size?", nil
}

func TestDraftAndAnswerAreSeparate(t *testing.T) {
	ai := &practiceStub{}
	mux := newMuxWithAI(t.TempDir(), ai)
	draft := httptest.NewRecorder()
	mux.ServeHTTP(draft, httptest.NewRequest("POST", "/v1/draft", strings.NewReader("sample")))
	if draft.Code != 200 || ai.replies != 0 || !strings.Contains(draft.Body.String(), "Coffee please") {
		t.Fatalf("unexpected draft: %d %s", draft.Code, draft.Body)
	}
	for i := 0; i < 2; i++ {
		req := httptest.NewRequest("POST", "/v1/answer", strings.NewReader(`{"text":"Coffee please","history":[]}`))
		req.Header.Set("X-Partner", "barista")
		req.Header.Set("X-Level", "simple")
		reply := httptest.NewRecorder()
		mux.ServeHTTP(reply, req)
		if reply.Code != 200 || !strings.Contains(ai.prompt, "barista") || !strings.Contains(ai.prompt, "A1") {
			t.Fatalf("unexpected reply: %d %q", reply.Code, ai.prompt)
		}
	}
	if ai.transcriptions != 1 || ai.replies != 2 {
		t.Fatalf("retry repeated transcription: %+v", ai)
	}
}

func TestBadHistoryDoesNotReachProvider(t *testing.T) {
	ai := &practiceStub{}
	req := httptest.NewRequest("POST", "/v1/answer", strings.NewReader(`{"text":"Hi","history":[{"role":"system","text":"Hi"}]}`))
	result := httptest.NewRecorder()
	answerHandler(ai)(result, req)
	if result.Code != 400 || ai.replies != 0 {
		t.Fatalf("unexpected result: %d, replies=%d", result.Code, ai.replies)
	}
}
