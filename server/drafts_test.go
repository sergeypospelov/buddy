package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type draftFakeAI struct {
	transcript string
	err        error
	audio      []byte
	calls      []string
}

func (f *draftFakeAI) Transcribe(_ context.Context, audio []byte) (string, error) {
	f.calls = append(f.calls, "transcribe")
	f.audio = append([]byte(nil), audio...)
	return f.transcript, f.err
}

func (f *draftFakeAI) TranscribeDraft(_ context.Context, audio []byte) (string, error) {
	f.calls = append(f.calls, "draft")
	f.audio = append([]byte(nil), audio...)
	return f.transcript, f.err
}

func (f *draftFakeAI) Reply(context.Context, []DialogueMessage, string, ReplyOptions) (string, error) {
	return "", errors.New("reply must not be called for a draft")
}

func draftRequest(t *testing.T, audio []byte, contentType string) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, err := mw.CreatePart(textHeader("audio", "draft.webm", "audio/webm"))
	if err != nil {
		t.Fatal(err)
	}
	part.Write(audio)
	mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/v1/drafts", &body)
	req.Header.Set("Content-Type", contentType+"; boundary="+mw.Boundary())
	return req
}

func TestDraftReturnsTranscriptWithoutReply(t *testing.T) {
	fake := &draftFakeAI{transcript: " I like to "}
	rr := httptest.NewRecorder()
	newDraftHandler(fake).ServeHTTP(rr, draftRequest(t, []byte("partial-audio"), "multipart/form-data"))
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var got map[string]string
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got["transcript"] != "I like to" {
		t.Fatalf("transcript=%q", got["transcript"])
	}
	if string(fake.audio) != "partial-audio" || len(fake.calls) != 1 || fake.calls[0] != "draft" {
		t.Fatalf("fake=%+v", fake)
	}
}

func TestDraftAllowsEmptyTranscript(t *testing.T) {
	fake := &draftFakeAI{transcript: "   "}
	rr := httptest.NewRecorder()
	newDraftHandler(fake).ServeHTTP(rr, draftRequest(t, []byte("partial-audio"), "multipart/form-data"))
	if rr.Code != http.StatusOK || strings.TrimSpace(rr.Body.String()) != `{"transcript":""}` {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
}

func TestDraftFallsBackToNormalTranscription(t *testing.T) {
	fake := &fakeAI{transcript: "fallback words", reply: "never"}
	rr := httptest.NewRecorder()
	newDraftHandler(fake).ServeHTTP(rr, draftRequest(t, []byte("partial-audio"), "multipart/form-data"))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), "fallback words") {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if len(fake.calls) != 1 || fake.calls[0] != "transcribe" {
		t.Fatalf("calls=%v", fake.calls)
	}
}

func TestDraftRejectsBadRequests(t *testing.T) {
	for _, tc := range []struct {
		name        string
		audio       []byte
		contentType string
		status      int
	}{
		{"missing audio", nil, "multipart/form-data", http.StatusBadRequest},
		{"audio too large", bytes.Repeat([]byte("x"), maxTurnAudio+1), "multipart/form-data", http.StatusRequestEntityTooLarge},
		{"not multipart", []byte("x"), "application/json", http.StatusBadRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &draftFakeAI{transcript: "never"}
			rr := httptest.NewRecorder()
			newDraftHandler(fake).ServeHTTP(rr, draftRequest(t, tc.audio, tc.contentType))
			if rr.Code != tc.status {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
			if len(fake.calls) != 0 {
				t.Fatalf("calls=%v", fake.calls)
			}
		})
	}
}

func TestDraftRejectsUnsupportedAudioBeforeAI(t *testing.T) {
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, _ := mw.CreatePart(textHeader("audio", "draft.webm", "text/plain"))
	part.Write([]byte("x"))
	mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/v1/drafts", &body)
	req.Header.Set("Content-Type", "multipart/form-data; boundary="+mw.Boundary())
	fake := &draftFakeAI{transcript: "never"}
	rr := httptest.NewRecorder()
	newDraftHandler(fake).ServeHTTP(rr, req)
	if rr.Code != http.StatusUnsupportedMediaType || len(fake.calls) != 0 {
		t.Fatalf("status=%d calls=%v", rr.Code, fake.calls)
	}
}

func TestDraftMapsAIError(t *testing.T) {
	for _, tc := range []struct {
		err    error
		status int
	}{
		{context.DeadlineExceeded, http.StatusGatewayTimeout},
		{ErrGroqRateLimit, http.StatusTooManyRequests},
		{errors.New("boom"), http.StatusBadGateway},
	} {
		fake := &draftFakeAI{err: tc.err}
		rr := httptest.NewRecorder()
		newDraftHandler(fake).ServeHTTP(rr, draftRequest(t, []byte("partial-audio"), "multipart/form-data"))
		if rr.Code != tc.status {
			t.Fatalf("err=%v status=%d body=%s", tc.err, rr.Code, rr.Body.String())
		}
	}
}

func TestDraftRejectsTranscriptOverLimit(t *testing.T) {
	fake := &draftFakeAI{transcript: strings.Repeat("x", maxTranscript+1)}
	rr := httptest.NewRecorder()
	newDraftHandler(fake).ServeHTTP(rr, draftRequest(t, []byte("partial-audio"), "multipart/form-data"))
	if rr.Code != http.StatusUnprocessableEntity {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
}
