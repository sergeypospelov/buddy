package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type fakeSpeechAI struct {
	fakeAI
	speakCalls []string
	audio      []byte
	speakErr   error
}

func (f *fakeSpeechAI) Speak(_ context.Context, text string) ([]byte, error) {
	f.calls = append(f.calls, "speak")
	f.speakCalls = append(f.speakCalls, text)
	if f.speakErr != nil {
		return nil, f.speakErr
	}
	return f.audio, nil
}

func newSpeechRequest(t *testing.T, body string) *http.Request {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/v1/speech", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	return req
}

func TestSpeechReturnsWAVForExactText(t *testing.T) {
	wav := []byte("RIFF\x00\x00\x00\x00WAVEfmt ")
	fake := &fakeSpeechAI{audio: wav}
	rr := httptest.NewRecorder()
	newSpeechHandler(fake).ServeHTTP(rr, newSpeechRequest(t, `{"text":"That sounds great!"}`))
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if got := rr.Header().Get("Content-Type"); got != "audio/wav" {
		t.Fatalf("Content-Type=%q", got)
	}
	if got := rr.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control=%q", got)
	}
	if got := rr.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options=%q", got)
	}
	if !bytes.Equal(rr.Body.Bytes(), wav) {
		t.Fatalf("body=%q", rr.Body.Bytes())
	}
	if len(fake.speakCalls) != 1 || fake.speakCalls[0] != "That sounds great!" {
		t.Fatalf("speakCalls=%q", fake.speakCalls)
	}
	if len(fake.calls) != 1 || fake.calls[0] != "speak" {
		t.Fatalf("calls=%v", fake.calls)
	}
}

func TestSpeechRejectsInvalidRequestsBeforeAI(t *testing.T) {
	hugeText := strings.Repeat("a", maxSpeechText+1)
	for _, tc := range []struct {
		name       string
		body       string
		wantStatus int
		wantCode   string
	}{
		{"invalid json", `{"text":`, 400, "invalid_request"},
		{"missing text", `{}`, 400, "invalid_request"},
		{"empty text", `{"text":""}`, 400, "invalid_request"},
		{"whitespace text", `{"text":"   "}`, 400, "invalid_request"},
		{"too long text", `{"text":"` + hugeText + `"}`, 400, "invalid_request"},
		{"trailing json", `{"text":"Hello"} {"text":"Again"}`, 400, "invalid_request"},
		{"body too large", `{"text":"` + strings.Repeat("a", maxSpeechBody) + `"}`, 413, "request_too_large"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeSpeechAI{audio: []byte("wav")}
			rr := httptest.NewRecorder()
			newSpeechHandler(fake).ServeHTTP(rr, newSpeechRequest(t, tc.body))
			var got map[string]string
			json.Unmarshal(rr.Body.Bytes(), &got)
			if rr.Code != tc.wantStatus || got["code"] != tc.wantCode {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
			if len(fake.calls) != 0 || len(fake.speakCalls) != 0 {
				t.Fatalf("AI was called: calls=%v speakCalls=%q", fake.calls, fake.speakCalls)
			}
		})
	}
}

func TestSpeechWithoutSpeakerReturnsUpstreamError(t *testing.T) {
	fake := &fakeAI{}
	rr := httptest.NewRecorder()
	newSpeechHandler(fake).ServeHTTP(rr, newSpeechRequest(t, `{"text":"Hello"}`))
	if rr.Code != http.StatusBadGateway || !strings.Contains(rr.Body.String(), `"code":"upstream_error"`) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	rr = httptest.NewRecorder()
	newSpeechHandler(nil).ServeHTTP(rr, newSpeechRequest(t, `{"text":"Hello"}`))
	if rr.Code != http.StatusBadGateway || !strings.Contains(rr.Body.String(), `"code":"upstream_error"`) {
		t.Fatalf("nil AI: status=%d body=%s", rr.Code, rr.Body.String())
	}
}

func TestSpeechMapsAIErrors(t *testing.T) {
	for _, tc := range []struct {
		name       string
		audio      []byte
		err        error
		wantStatus int
		wantCode   string
	}{
		{"rate limit", nil, ErrGroqRateLimit, 429, "rate_limited"},
		{"timeout", nil, context.DeadlineExceeded, 504, "timeout"},
		{"upstream", nil, errors.New("boom"), 502, "upstream_error"},
		{"empty audio", nil, nil, 502, "upstream_error"},
		{"oversized audio", make([]byte, maxSpeechAudio+1), nil, 502, "upstream_error"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeSpeechAI{audio: tc.audio, speakErr: tc.err}
			rr := httptest.NewRecorder()
			newSpeechHandler(fake).ServeHTTP(rr, newSpeechRequest(t, `{"text":"Hello"}`))
			var got map[string]string
			json.Unmarshal(rr.Body.Bytes(), &got)
			if rr.Code != tc.wantStatus || got["code"] != tc.wantCode {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
		})
	}
}

func TestGroqSpeakContract(t *testing.T) {
	wav := []byte("RIFF-fake-wav")
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/openai/v1/audio/speech" {
			t.Errorf("request = %s %s", r.Method, r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer dummy-key" {
			t.Errorf("Authorization=%q", r.Header.Get("Authorization"))
		}
		if r.Header.Get("Content-Type") != "application/json" {
			t.Errorf("Content-Type=%q", r.Header.Get("Content-Type"))
		}
		if r.Header.Get("Accept") != "audio/wav" {
			t.Errorf("Accept=%q", r.Header.Get("Accept"))
		}
		var payload struct {
			Model          string `json:"model"`
			Input          string `json:"input"`
			Voice          string `json:"voice"`
			ResponseFormat string `json:"response_format"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		if payload.Model != speechModel || payload.Input != "That sounds great!" || payload.Voice != speechVoice || payload.ResponseFormat != "wav" {
			t.Errorf("payload=%+v", payload)
		}
		w.Header().Set("Content-Type", "audio/wav")
		w.Write(wav)
	}))
	got, err := client.Speak(context.Background(), "That sounds great!")
	if err != nil || !bytes.Equal(got, wav) {
		t.Fatalf("Speak = %q, %v", got, err)
	}
}

func TestGroqSpeakErrors(t *testing.T) {
	for _, tc := range []struct {
		name       string
		status     int
		body       string
		wantErr    error
		delay      time.Duration
		shortDead  bool
	}{
		{"rate limit", http.StatusTooManyRequests, `{}`, ErrGroqRateLimit, 0, false},
		{"upstream error", http.StatusInternalServerError, `oops`, ErrGroqUpstream, 0, false},
		{"empty audio", http.StatusOK, ``, ErrGroqResponse, 0, false},
		{"timeout", http.StatusOK, ``, context.DeadlineExceeded, 80 * time.Millisecond, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if tc.delay > 0 {
					time.Sleep(tc.delay)
				}
				w.WriteHeader(tc.status)
				io.WriteString(w, tc.body)
			}))
			t.Cleanup(srv.Close)
			client := &Groq{apiKey: "dummy-key", baseURL: srv.URL + "/openai/v1", client: srv.Client(), deadline: time.Second}
			if tc.shortDead {
				client.deadline = 20 * time.Millisecond
			}
			_, err := client.Speak(context.Background(), "Hello")
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("Speak error = %v, want %v", err, tc.wantErr)
			}
		})
	}
}
