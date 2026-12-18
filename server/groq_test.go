package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func testGroq(t *testing.T, handler http.Handler) *Groq {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	return &Groq{apiKey: "dummy-key", baseURL: srv.URL + "/openai/v1", client: srv.Client(), deadline: time.Second}
}

func audioFixture(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile("testdata/" + path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestDigitalSilenceSkipsGroq(t *testing.T) {
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("silent audio reached the provider")
	}))
	rr := httptest.NewRecorder()
	newTurnHandler(client).ServeHTTP(rr, turnRequest(t, audioFixture(t, "digital-silence.webm"), `[]`, "multipart/form-data"))
	if rr.Code != 422 || !strings.Contains(rr.Body.String(), `"code":"empty_transcript"`) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
}

func TestGroqTranscribeContract(t *testing.T) {
	audio := audioFixture(t, "electron-synthetic.webm")
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/openai/v1/audio/transcriptions" || r.Header.Get("Authorization") != "Bearer dummy-key" {
			t.Errorf("request = %s %s auth=%q", r.Method, r.URL, r.Header.Get("Authorization"))
		}
		mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || mediaType != "multipart/form-data" {
			t.Fatalf("content type: %v", err)
		}
		form, err := multipart.NewReader(r.Body, params["boundary"]).ReadForm(1024)
		if err != nil {
			t.Fatal(err)
		}
		if string(form.File["file"][0].Header.Get("Content-Disposition")) == "" {
			t.Fatal("missing file disposition")
		}
		file, _ := form.File["file"][0].Open()
		defer file.Close()
		got, _ := io.ReadAll(file)
		if !bytes.Equal(got, audio) || form.File["file"][0].Filename != "turn.webm" {
			t.Errorf("file = %q name=%q", got, form.File["file"][0].Filename)
		}
		if v := form.Value["response_format"]; len(v) != 1 || v[0] != "verbose_json" {
			t.Errorf("response format = %v", v)
		}
		if form.Value["model"][0] != transcriptionModel {
			t.Errorf("model = %q", form.Value["model"][0])
		}
		if got := form.Value["timestamp_granularities[]"]; len(got) != 2 || got[0] != "word" || got[1] != "segment" {
			t.Errorf("timestamps = %v", got)
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"text":"hello"}`)
	}))
	got, err := client.Transcribe(context.Background(), audio)
	if err != nil || got.Text != "hello" {
		t.Fatalf("Transcribe = %+v, %v", got, err)
	}
}

func TestGroqTranscribeWordTimingsAndConfidence(t *testing.T) {
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{
			"text":"I go home",
			"duration":1.5,
			"words":[
				{"word":"I","start":0.0,"end":0.2},
				{"word":"go","start":0.2,"end":0.7},
				{"word":"home","start":0.9,"end":0.9}
			],
			"segments":[{"no_speech_prob":0.05,"avg_logprob":-0.3}]
		}`)
	}))
	got, err := client.Transcribe(context.Background(), audioFixture(t, "electron-synthetic.webm"))
	if err != nil {
		t.Fatal(err)
	}
	if got.Text != "I go home" || got.Uncertain || len(got.Words) != 3 {
		t.Fatalf("Transcribe = %+v", got)
	}
	if got.Words[0] != (WordTiming{Word: "I", StartMs: 0, EndMs: 200, Reliable: true}) {
		t.Errorf("word 0 = %+v", got.Words[0])
	}
	if got.Words[1] != (WordTiming{Word: "go", StartMs: 200, EndMs: 700, Reliable: true}) {
		t.Errorf("word 1 = %+v", got.Words[1])
	}
	if got.Words[2].Reliable {
		t.Errorf("degenerate word bounds must be unreliable: %+v", got.Words[2])
	}

	lowConfidence := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"text":"I go home","segments":[{"no_speech_prob":0.05,"avg_logprob":-1.4}]}`)
	}))
	got, err = lowConfidence.Transcribe(context.Background(), audioFixture(t, "electron-synthetic.webm"))
	if err != nil || !got.Uncertain || len(got.Words) != 0 {
		t.Fatalf("Transcribe = %+v, %v", got, err)
	}
}

func TestGroqTranscribeFallsBackOnRateLimit(t *testing.T) {
	var models []string
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || mediaType != "multipart/form-data" {
			t.Fatalf("content type: %v", err)
		}
		form, err := multipart.NewReader(r.Body, params["boundary"]).ReadForm(1024)
		if err != nil {
			t.Fatal(err)
		}
		model := form.Value["model"][0]
		models = append(models, model)
		if model == transcriptionModel {
			w.WriteHeader(http.StatusTooManyRequests)
			io.WriteString(w, `{"error":{"code":"rate_limit_exceeded"}}`)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"text":"fallback transcript"}`)
	}))
	got, err := client.Transcribe(context.Background(), audioFixture(t, "electron-synthetic.webm"))
	if err != nil || got.Text != "fallback transcript" {
		t.Fatalf("Transcribe = %+v, %v", got, err)
	}
	if len(models) != 2 || models[0] != transcriptionModel || models[1] != fallbackTranscriptionModel {
		t.Fatalf("models = %v", models)
	}
}

func TestGroqTranscribeRateLimitedWhenAllModelsLimited(t *testing.T) {
	calls := 0
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.WriteHeader(http.StatusTooManyRequests)
		io.WriteString(w, `{"error":{"code":"rate_limit_exceeded"}}`)
	}))
	if _, err := client.Transcribe(context.Background(), audioFixture(t, "electron-synthetic.webm")); !errors.Is(err, ErrGroqRateLimit) || calls != 2 {
		t.Fatalf("err = %v calls=%d, want ErrGroqRateLimit after 2 calls", err, calls)
	}
}

func TestTurnGroqTranscriptionOutcome(t *testing.T) {
	for _, tc := range []struct {
		name, upstream string
		wantStatus     int
	}{
		{"missing text", `{}`, 502},
		{"null text", `{"text":null}`, 502},
		{"empty text", `{"text":""}`, 422},
		{"blank text", `{"text":"  "}`, 422},
		{"no speech in any segment", `{"text":"Thank you","segments":[{"no_speech_prob":0.94},{"no_speech_prob":0.89}]}`, 422},
		{"spoken short phrase", `{"text":"Thank you","segments":[{"no_speech_prob":0.98},{"no_speech_prob":0.02}]}`, 200},
		{"unknown confidence", `{"text":"Thank you","segments":[{}]}`, 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var chatCalls int
			client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/openai/v1/audio/transcriptions" {
					io.WriteString(w, tc.upstream)
					return
				}
				chatCalls++
				io.WriteString(w, `{"choices":[{"message":{"content":"You're welcome!"}}]}`)
			}))
			rr := httptest.NewRecorder()
			newTurnHandler(client).ServeHTTP(rr, turnRequest(t, audioFixture(t, "electron-synthetic.webm"), `[]`, "multipart/form-data"))
			if rr.Code != tc.wantStatus {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
			switch tc.wantStatus {
			case 200:
				if chatCalls != 1 || !strings.Contains(rr.Body.String(), `"transcript":"Thank you"`) {
					t.Fatalf("calls=%d body=%s", chatCalls, rr.Body.String())
				}
			case 422:
				if chatCalls != 0 || !strings.Contains(rr.Body.String(), `"code":"empty_transcript"`) {
					t.Fatalf("calls=%d body=%s", chatCalls, rr.Body.String())
				}
			case 502:
				if chatCalls != 0 {
					t.Fatalf("unexpected chat calls=%d", chatCalls)
				}
			}
		})
	}
}

func TestGroqReplyContract(t *testing.T) {
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/openai/v1/chat/completions" {
			t.Errorf("path = %q", r.URL.Path)
		}
		var payload struct {
			Model    string `json:"model"`
			Messages []struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"messages"`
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
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"choices":[{"message":{"content":"Nice!"}}]}`)
	}))
	got, err := client.Reply(context.Background(), []DialogueMessage{{Role: "user", Text: "I cook."}, {Role: "buddy", Text: "What do you cook?"}}, "Pasta.", SpeechComplex, CharacterBuddy)
	if err != nil || got != "Nice!" {
		t.Fatalf("Reply = %q, %v", got, err)
	}
}

func TestGroqReplyPromptsByComplexity(t *testing.T) {
	for _, tc := range []struct {
		complexity SpeechComplexity
		must       []string
		mustNot    string
	}{
		{SpeechSimple, []string{"simple everyday vocabulary", "short sentences"}, "rich, varied vocabulary"},
		{SpeechComplex, []string{"rich, varied vocabulary", "more elaborate sentences"}, "simple everyday vocabulary"},
	} {
		t.Run(string(tc.complexity), func(t *testing.T) {
			client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var payload struct {
					Messages []struct {
						Role, Content string
					} `json:"messages"`
				}
				if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
					t.Fatal(err)
				}
				prompt := payload.Messages[0].Content
				for _, want := range tc.must {
					if !strings.Contains(prompt, want) {
						t.Errorf("prompt = %q, want %q", prompt, want)
					}
				}
				if strings.Contains(prompt, tc.mustNot) {
					t.Errorf("prompt = %q, must not contain %q", prompt, tc.mustNot)
				}
				io.WriteString(w, `{"choices":[{"message":{"content":"Nice!"}}]}`)
			}))
			if _, err := client.Reply(context.Background(), nil, "Hello", tc.complexity, CharacterBuddy); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestGroqReplyPromptsByCharacter(t *testing.T) {
	prompts := map[Character]string{}
	for _, tc := range []struct {
		character Character
		must      []string
		mustNot   []string
	}{
		{CharacterBuddy, []string{"conversational English practice partner", "Your name is Buddy", "Never call yourself Chat"}, []string{"barista"}},
		{CharacterBarista, []string{"barista", "take their order"}, []string{"English teacher"}},
		{CharacterTeacher, []string{"English teacher", "practise"}, []string{"barista"}},
	} {
		t.Run(string(tc.character), func(t *testing.T) {
			client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var payload struct {
					Messages []struct {
						Role, Content string
					} `json:"messages"`
				}
				if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
					t.Fatal(err)
				}
				prompt := payload.Messages[0].Content
				prompts[tc.character] = prompt
				for _, want := range tc.must {
					if !strings.Contains(strings.ToLower(prompt), strings.ToLower(want)) {
						t.Errorf("prompt = %q, want %q", prompt, want)
					}
				}
				for _, unwanted := range tc.mustNot {
					if strings.Contains(strings.ToLower(prompt), strings.ToLower(unwanted)) {
						t.Errorf("prompt = %q, must not contain %q", prompt, unwanted)
					}
				}
				io.WriteString(w, `{"choices":[{"message":{"content":"Nice!"}}]}`)
			}))
			if _, err := client.Reply(context.Background(), nil, "Hello", SpeechSimple, tc.character); err != nil {
				t.Fatal(err)
			}
		})
	}
	seen := map[string]bool{}
	for _, prompt := range prompts {
		if seen[prompt] {
			t.Fatal("characters share a system prompt")
		}
		seen[prompt] = true
	}
}

func TestGroqReviewContract(t *testing.T) {
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/openai/v1/chat/completions" {
			t.Errorf("path = %q", r.URL.Path)
		}
		var payload struct {
			Model               string `json:"model"`
			ReasoningEffort     string `json:"reasoning_effort"`
			MaxCompletionTokens int    `json:"max_completion_tokens"`
			ResponseFormat      struct {
				Type string `json:"type"`
			} `json:"response_format"`
			Messages []struct {
				Role, Content string
			} `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		if payload.Model != chatModel || payload.ResponseFormat.Type != "json_object" || payload.ReasoningEffort != "low" || payload.MaxCompletionTokens != 2048 {
			t.Errorf("payload = %+v", payload)
		}
		if len(payload.Messages) != 2 || payload.Messages[0].Role != "system" || payload.Messages[1].Role != "user" {
			t.Fatalf("messages = %+v", payload.Messages)
		}
		system := payload.Messages[0].Content
		for _, want := range []string{"English teacher", "latest message", "JSON", "mistakes", "who", "What is your favorite football player?", "Never invent quotes or errors"} {
			if !strings.Contains(system, want) {
				t.Errorf("system prompt = %q, want %q", system, want)
			}
		}
		if payload.Messages[1].Content != "I goes" {
			t.Errorf("review content = %q, want only the latest user message", payload.Messages[1].Content)
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"choices":[{"message":{"content":"{\"praise\":{\"quote\":\"I like tea\",\"explanation\":\"Хорошая фраза\"},\"mistakes\":[{\"quote\":\"I goes\",\"word\":\"goes\",\"correction\":\"I go\",\"explanation\":\"Нужно go\"}]}"}}]}`)
	}))
	got, err := client.Review(context.Background(), []DialogueMessage{{Role: "user", Text: "I like tea"}, {Role: "buddy", Text: "Me too"}, {Role: "user", Text: "I goes"}})
	if err != nil {
		t.Fatal(err)
	}
	if got.Praise.Quote != "I like tea" || len(got.Mistakes) != 1 || got.Mistakes[0].Correction != "I go" || got.Mistakes[0].Word != "goes" {
		t.Fatalf("Review = %+v", got)
	}
}

func TestGroqReviewParsesWrappedJSON(t *testing.T) {
	for _, tc := range []struct{ name, content string }{
		{"code fence", "```json\n{\"praise\":{\"quote\":\"Hi\",\"explanation\":\"Хорошо\"},\"mistakes\":[]}\n```"},
		{"surrounding prose", "Here is the review: {\"praise\":{\"quote\":\"Hi\",\"explanation\":\"Хорошо\"},\"mistakes\":[]} Done."},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				data, _ := json.Marshal(map[string]any{"choices": []map[string]any{{"message": map[string]string{"content": tc.content}}}})
				w.Write(data)
			}))
			got, err := client.Review(context.Background(), []DialogueMessage{{Role: "user", Text: "Hi"}})
			if err != nil || got.Praise.Quote != "Hi" || len(got.Mistakes) != 0 {
				t.Fatalf("Review = %+v, %v", got, err)
			}
		})
	}
}

func TestGroqReviewRejectsInvalidResponses(t *testing.T) {
	for _, tc := range []struct{ name, content string }{
		{"malformed", "not json"},
		{"missing praise", `{"praise":{},"mistakes":[]}`},
		{"empty mistake correction", `{"praise":{"quote":"Hi","explanation":"Хорошо"},"mistakes":[{"quote":"Hi","word":"Hi","correction":"","explanation":"x"}]}`},
		{"empty mistake word", `{"praise":{"quote":"Hi","explanation":"Хорошо"},"mistakes":[{"quote":"Hi","correction":"Hi","explanation":"x"}]}`},
		{"no choices", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if tc.content == "" {
					io.WriteString(w, `{"choices":[]}`)
					return
				}
				data, _ := json.Marshal(map[string]any{"choices": []map[string]any{{"message": map[string]string{"content": tc.content}}}})
				w.Write(data)
			}))
			if _, err := client.Review(context.Background(), []DialogueMessage{{Role: "user", Text: "Hi"}}); !errors.Is(err, ErrGroqResponse) {
				t.Fatalf("err = %v, want ErrGroqResponse", err)
			}
		})
	}
}

func TestGroqErrorsAndNoRetry(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		body   string
		want   error
		calls  int
	}{
		{"upstream", 500, "secret body", ErrGroqUpstream, 1}, {"rate limit", 429, "secret body", ErrGroqRateLimit, 2}, {"malformed", 200, "{}", ErrGroqResponse, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				w.WriteHeader(tc.status)
				io.WriteString(w, tc.body)
			}))
			_, err := client.Transcribe(context.Background(), audioFixture(t, "electron-synthetic.webm"))
			if !errors.Is(err, tc.want) || calls != tc.calls {
				t.Fatalf("error=%v calls=%d want calls=%d", err, calls, tc.calls)
			}
			if strings.Contains(err.Error(), "secret") {
				t.Fatal("error leaked response")
			}
		})
	}
}

func TestGroqDeadline(t *testing.T) {
	released := make(chan struct{})
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-released:
		}
	}))
	defer close(released)
	client.deadline = 10 * time.Millisecond
	_, err := client.Transcribe(context.Background(), audioFixture(t, "electron-synthetic.webm"))
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("error = %v, want deadline", err)
	}
}
