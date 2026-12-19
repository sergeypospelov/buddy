package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type fakeSpeechSynthesizer struct {
	text  string
	audio []byte
	err   error
	calls int
}

func (s *fakeSpeechSynthesizer) Synthesize(_ context.Context, text string) ([]byte, error) {
	s.calls++
	s.text = text
	return s.audio, s.err
}

func speechRequestForTest(body string) *http.Request {
	request := httptest.NewRequest(http.MethodPost, "/v1/speech", strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	return request
}

func TestSpeechConfigurationIsOptionalAndServerOnly(t *testing.T) {
	t.Setenv("ELEVENLABS_API_KEY", "")
	t.Setenv("ELEVENLABS_VOICE_ID", "test-voice")
	t.Setenv("ELEVENLABS_MODEL_ID", "")
	if got := speechSynthesizerFromEnv(); got != nil {
		t.Fatalf("provider without API key = %T, want nil", got)
	}
	rr := httptest.NewRecorder()
	newMuxWithAI(writeWebBuild(t), nil).ServeHTTP(rr, speechRequestForTest(`{"text":"Hello"}`))
	if rr.Code != http.StatusServiceUnavailable || !strings.Contains(rr.Body.String(), `"code":"tts_not_configured"`) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}

	t.Setenv("ELEVENLABS_API_KEY", "test-only-key")
	t.Setenv("BUDDY_E2E_TTS", "1")
	if got := speechSynthesizerFromEnv(); got == nil {
		t.Fatal("server-side configuration with API key and voice ID is unavailable")
	}
	if strings.Contains(rr.Body.String(), "test-only-key") {
		t.Fatalf("configuration response leaked an API key: %s", rr.Body.String())
	}
}

func TestSpeechEndpointValidatesTextAndReturnsMP3(t *testing.T) {
	synth := &fakeSpeechSynthesizer{audio: []byte("ID3test-audio")}
	requestText := "  Hello there.  "
	rr := httptest.NewRecorder()
	newSpeechHandler(synth).ServeHTTP(rr, speechRequestForTest(`{"text":"`+requestText+`"}`))
	if rr.Code != http.StatusOK || rr.Header().Get("Content-Type") != "audio/mpeg" {
		t.Fatalf("status=%d content-type=%q body=%s", rr.Code, rr.Header().Get("Content-Type"), rr.Body.String())
	}
	if synth.calls != 1 || synth.text != requestText || rr.Body.String() != "ID3test-audio" {
		t.Fatalf("calls=%d text=%q audio=%q", synth.calls, synth.text, rr.Body.String())
	}

	for _, body := range []string{
		`{"text":"  "}`,
		`{"text":"` + strings.Repeat("a", maxSpeechText+1) + `"}`,
		`{"text":"Hello","history":[]}`,
	} {
		invalid := httptest.NewRecorder()
		newSpeechHandler(synth).ServeHTTP(invalid, speechRequestForTest(body))
		if invalid.Code != http.StatusBadRequest {
			t.Errorf("body length %d status=%d, want 400", len(body), invalid.Code)
		}
	}
	if synth.calls != 1 {
		t.Fatalf("invalid input reached TTS provider %d times", synth.calls-1)
	}
}

func TestElevenLabsRequestContract(t *testing.T) {
	const apiKey = "test-only-elevenlabs-key"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/text-to-speech/voice-test" {
			t.Errorf("request = %s %s", r.Method, r.URL.Path)
		}
		if r.URL.Query().Get("output_format") != "mp3_44100_128" || r.Header.Get("xi-api-key") != apiKey {
			t.Errorf("query=%v API key header=%q", r.URL.Query(), r.Header.Get("xi-api-key"))
		}
		if r.Header.Get("Content-Type") != "application/json" {
			t.Errorf("Content-Type = %q", r.Header.Get("Content-Type"))
		}
		var payload map[string]string
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		if len(payload) != 2 || payload["text"] != "Only this reply" || payload["model_id"] != elevenLabsModel {
			t.Errorf("payload = %#v", payload)
		}
		w.Header().Set("Content-Type", "audio/mpeg")
		_, _ = w.Write([]byte("ID3mock-mp3"))
	}))
	defer server.Close()

	provider := NewElevenLabsAt(apiKey, "voice-test", "", server.URL, server.Client())
	audio, err := provider.Synthesize(context.Background(), "Only this reply")
	if err != nil || string(audio) != "ID3mock-mp3" {
		t.Fatalf("audio=%q err=%v", audio, err)
	}
}

func TestSpeechEndpointReturnsSafeUpstreamError(t *testing.T) {
	const apiKey = "test-only-secret-key"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = io.WriteString(w, "upstream diagnostic included "+apiKey)
	}))
	defer upstream.Close()
	provider := NewElevenLabsAt(apiKey, "voice-test", "", upstream.URL, upstream.Client())
	rr := httptest.NewRecorder()
	newSpeechHandler(provider).ServeHTTP(rr, speechRequestForTest(`{"text":"Hello"}`))
	if rr.Code != http.StatusBadGateway || !strings.Contains(rr.Body.String(), `"code":"speech_unavailable"`) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if strings.Contains(rr.Body.String(), apiKey) || strings.Contains(rr.Body.String(), "upstream diagnostic") {
		t.Fatalf("response leaked upstream details: %s", rr.Body.String())
	}
}

func TestElevenLabsRejectsNonMP3Responses(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"text":"not audio"}`)
	}))
	defer upstream.Close()
	provider := NewElevenLabsAt("test-key", "voice-test", "", upstream.URL, upstream.Client())
	if _, err := provider.Synthesize(context.Background(), "Hello"); err != ErrSpeechAudio {
		t.Fatalf("Synthesize error = %v, want invalid audio", err)
	}
}
