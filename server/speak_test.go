package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type fakeSpeaker struct {
	fakeAI
	spoken string
	audio  []byte
	err    error
}

func (f *fakeSpeaker) Speak(_ context.Context, text string) ([]byte, error) {
	f.spoken = text
	return f.audio, f.err
}

func TestSpeakReturnsAudio(t *testing.T) {
	fake := &fakeSpeaker{audio: []byte("RIFF-audio")}
	req := httptest.NewRequest(http.MethodPost, "/v1/speak", strings.NewReader(`{"text":" That sounds great! "}`))
	rr := httptest.NewRecorder()
	newSpeakHandler(fake).ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if got := rr.Header().Get("Content-Type"); got != "audio/wav" {
		t.Fatalf("Content-Type=%q", got)
	}
	if fake.spoken != "That sounds great!" || string(rr.Body.Bytes()) != "RIFF-audio" {
		t.Fatalf("spoken=%q body=%q", fake.spoken, rr.Body.String())
	}
}

func TestSpeakRejectsInvalidRequests(t *testing.T) {
	for _, tc := range []struct{ name, body string }{
		{"bad json", `{`},
		{"empty text", `{"text":"   "}`},
		{"too long", `{"text":"` + strings.Repeat("a", maxSpeakText+1) + `"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeSpeaker{audio: []byte("x")}
			req := httptest.NewRequest(http.MethodPost, "/v1/speak", strings.NewReader(tc.body))
			rr := httptest.NewRecorder()
			newSpeakHandler(fake).ServeHTTP(rr, req)
			if rr.Code != http.StatusBadRequest || fake.spoken != "" {
				t.Fatalf("status=%d spoken=%q", rr.Code, fake.spoken)
			}
		})
	}
}

func TestSpeakUnavailableWithoutSpeaker(t *testing.T) {
	fake := &fakeAI{transcript: "x", reply: "y"}
	req := httptest.NewRequest(http.MethodPost, "/v1/speak", strings.NewReader(`{"text":"hello"}`))
	rr := httptest.NewRecorder()
	newSpeakHandler(fake).ServeHTTP(rr, req)
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
}
