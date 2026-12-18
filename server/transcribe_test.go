package main

import (
	"bytes"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func audioRequest(t *testing.T, audio []byte) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, err := mw.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	if err != nil {
		t.Fatal(err)
	}
	part.Write(audio)
	mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/v1/transcribe", &body)
	req.Header.Set("Content-Type", "multipart/form-data; boundary="+mw.Boundary())
	return req
}

func TestTranscribeReturnsTextWithoutHistory(t *testing.T) {
	fake := &fakeAI{
		transcript: " hello ", reply: "never", uncertain: true,
		words: []WordTiming{{Word: "hello", StartMs: 100, EndMs: 400, Reliable: true}},
	}
	rr := httptest.NewRecorder()
	newTranscribeHandler(fake).ServeHTTP(rr, audioRequest(t, []byte("current-audio")))
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var got struct {
		Transcript string       `json:"transcript"`
		Words      []WordTiming `json:"words"`
		Uncertain  bool         `json:"uncertain"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Transcript != "hello" || !got.Uncertain || len(got.Words) != 1 || got.Words[0] != fake.words[0] {
		t.Fatalf("response=%+v", got)
	}
	if string(fake.audio) != "current-audio" || len(fake.calls) != 1 || fake.calls[0] != "transcribe" {
		t.Fatalf("fake=%+v", fake)
	}
}

func TestTranscribeRejectsHistoryAndEmptyTranscript(t *testing.T) {
	fake := &fakeAI{transcript: "hello", reply: "never"}
	req := turnRequest(t, []byte("x"), `[]`, "multipart/form-data")
	rr := httptest.NewRecorder()
	newTranscribeHandler(fake).ServeHTTP(rr, req)
	if rr.Code != http.StatusBadRequest || len(fake.calls) != 0 {
		t.Fatalf("history status=%d calls=%v", rr.Code, fake.calls)
	}

	empty := &fakeAI{transcript: "   ", reply: "never"}
	rr = httptest.NewRecorder()
	newTranscribeHandler(empty).ServeHTTP(rr, audioRequest(t, []byte("x")))
	if rr.Code != http.StatusUnprocessableEntity || len(empty.calls) != 1 {
		t.Fatalf("empty status=%d calls=%v", rr.Code, empty.calls)
	}
}

func TestReplyGeneratesFromTranscript(t *testing.T) {
	fake := &fakeAI{transcript: " hello ", reply: " Hi there "}
	req := httptest.NewRequest(http.MethodPost, "/v1/reply", strings.NewReader(`{"history":[{"role":"user","text":"Earlier"}],"transcript":" hello "}`))
	rr := httptest.NewRecorder()
	newReplyHandler(fake).ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var got map[string]string
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got["reply"] != "Hi there" {
		t.Fatalf("response=%v", got)
	}
	if len(fake.history) != 1 || len(fake.calls) != 1 || fake.calls[0] != "reply" || fake.complexity != SpeechSimple || fake.character != CharacterBuddy {
		t.Fatalf("fake=%+v", fake)
	}
}

func TestReplyComplexityModes(t *testing.T) {
	for _, tc := range []struct {
		body string
		want SpeechComplexity
	}{
		{`{"history":[],"transcript":"hello"}`, SpeechSimple},
		{`{"history":[],"transcript":"hello","complexity":"simple"}`, SpeechSimple},
		{`{"history":[],"transcript":"hello","complexity":"complex"}`, SpeechComplex},
	} {
		fake := &fakeAI{transcript: "hello", reply: "Hi there", complexity: "unset"}
		req := httptest.NewRequest(http.MethodPost, "/v1/reply", strings.NewReader(tc.body))
		rr := httptest.NewRecorder()
		newReplyHandler(fake).ServeHTTP(rr, req)
		if rr.Code != http.StatusOK || fake.complexity != tc.want {
			t.Fatalf("body=%s status=%d complexity=%q want %q", tc.body, rr.Code, fake.complexity, tc.want)
		}
	}
}

func TestReplyCharacters(t *testing.T) {
	for _, tc := range []struct {
		body string
		want Character
	}{
		{`{"history":[],"transcript":"hello"}`, CharacterBuddy},
		{`{"history":[],"transcript":"hello","character":"buddy"}`, CharacterBuddy},
		{`{"history":[],"transcript":"hello","character":"barista"}`, CharacterBarista},
		{`{"history":[],"transcript":"hello","character":"teacher"}`, CharacterTeacher},
	} {
		fake := &fakeAI{transcript: "hello", reply: "Hi there", character: "unset"}
		req := httptest.NewRequest(http.MethodPost, "/v1/reply", strings.NewReader(tc.body))
		rr := httptest.NewRecorder()
		newReplyHandler(fake).ServeHTTP(rr, req)
		if rr.Code != http.StatusOK || fake.character != tc.want {
			t.Fatalf("body=%s status=%d character=%q want %q", tc.body, rr.Code, fake.character, tc.want)
		}
	}
}

func TestReplyRejectsInvalidRequests(t *testing.T) {
	for _, tc := range []struct {
		name, body string
	}{
		{"bad json", `{`},
		{"bad history", `{"history":[{"role":"buddy","text":"out of order"}],"transcript":"hello"}`},
		{"empty transcript", `{"history":[],"transcript":"   "}`},
		{"unknown complexity", `{"history":[],"transcript":"hello","complexity":"advanced"}`},
		{"unknown character", `{"history":[],"transcript":"hello","character":"pirate"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{transcript: "x", reply: "y"}
			req := httptest.NewRequest(http.MethodPost, "/v1/reply", strings.NewReader(tc.body))
			rr := httptest.NewRecorder()
			newReplyHandler(fake).ServeHTTP(rr, req)
			if rr.Code != http.StatusBadRequest || len(fake.calls) != 0 {
				t.Fatalf("status=%d calls=%v", rr.Code, fake.calls)
			}
		})
	}
}
