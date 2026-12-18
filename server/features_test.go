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

type optionsCapturingAI struct {
	fakeAI
	opts TurnOptions
}

func (o *optionsCapturingAI) Reply(ctx context.Context, history []DialogueMessage, transcript string) (string, error) {
	o.opts = turnOptionsFromContext(ctx)
	return o.fakeAI.Reply(ctx, history, transcript)
}

func turnRequestWithOptions(t *testing.T, audio []byte, history, difficulty, persona string) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, err := mw.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	if err != nil {
		t.Fatal(err)
	}
	part.Write(audio)
	mw.WriteField("history", history)
	if difficulty != "" {
		mw.WriteField("difficulty", difficulty)
	}
	if persona != "" {
		mw.WriteField("persona", persona)
	}
	mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/v1/turns", &body)
	req.Header.Set("Content-Type", "multipart/form-data; boundary="+mw.Boundary())
	return req
}

func TestTurnOptionsValidationAndPropagation(t *testing.T) {
	ai := &optionsCapturingAI{fakeAI: fakeAI{transcript: "Let's order coffee", reply: "Sure!"}}
	req := turnRequestWithOptions(t, []byte("x"), `[]`, "advanced", "barista")
	rr := httptest.NewRecorder()
	newTurnHandler(ai).ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if ai.opts.Difficulty != "advanced" || ai.opts.Persona != "barista" {
		t.Fatalf("opts=%+v", ai.opts)
	}

	for _, tc := range []struct {
		name, difficulty, persona, code string
	}{
		{"invalid difficulty", "expert", "", "invalid_difficulty"},
		{"invalid persona", "", "pirate", "invalid_persona"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := turnRequestWithOptions(t, []byte("x"), `[]`, tc.difficulty, tc.persona)
			rr := httptest.NewRecorder()
			newTurnHandler(ai).ServeHTTP(rr, req)
			if rr.Code != http.StatusBadRequest || !strings.Contains(rr.Body.String(), tc.code) {
				t.Fatalf("status=%d body=%s want=%s", rr.Code, rr.Body.String(), tc.code)
			}
		})
	}
}

func TestBuildSystemPromptVariesByOptions(t *testing.T) {
	simpleTeacher := buildSystemPrompt(TurnOptions{Difficulty: "simple", Persona: "teacher"})
	advTeacher := buildSystemPrompt(TurnOptions{Difficulty: "advanced", Persona: "teacher"})
	simpleBarista := buildSystemPrompt(TurnOptions{Difficulty: "simple", Persona: "barista"})
	if simpleTeacher == advTeacher {
		t.Fatal("difficulty did not change system prompt")
	}
	if simpleTeacher == simpleBarista {
		t.Fatal("persona did not change system prompt")
	}
	if !strings.Contains(simpleBarista, "barista") {
		t.Fatalf("barista prompt missing role: %s", simpleBarista)
	}
}

func TestGroqReviewContractAndNormalization(t *testing.T) {
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/openai/v1/chat/completions" {
			t.Errorf("path=%s", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"choices":[{"message":{"content":"{\"strength\":{\"quote\":\"I like coffee\",\"explanation\":\"Хорошая фраза\"},\"issues\":[],\"criteria\":[{\"id\":\"grammar\",\"label\":\"Грамматика\",\"score\":5,\"status\":\"scored\",\"example\":\"I like coffee\",\"explanation\":\"Верно\"}]}"}}]}`)
	}))

	rr := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/v1/review", strings.NewReader(`{"history":[{"role":"user","text":"I like coffee"}]}`))
	newReviewHandler(client).ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var got ReviewResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Strength.Quote != "I like coffee" || len(got.Issues) != 0 || len(got.Criteria) != 4 {
		t.Fatalf("review=%+v", got)
	}
	if got.Criteria[0].Status != "scored" || got.Criteria[0].Score == nil || *got.Criteria[0].Score != 5 {
		t.Fatalf("grammar=%+v", got.Criteria[0])
	}
	if got.Criteria[1].Status != "insufficient_data" || got.Criteria[1].Score != nil {
		t.Fatalf("tense_consistency=%+v", got.Criteria[1])
	}
}

func TestReviewHandlerRejectsEmptyOrInvalidHistory(t *testing.T) {
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("invalid request reached upstream")
	}))
	for _, body := range []string{`{}`, `{"history":[]}`, `{"history":[{"role":"buddy","text":"hi"}]}`} {
		rr := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/v1/review", strings.NewReader(body))
		newReviewHandler(client).ServeHTTP(rr, req)
		if rr.Code != http.StatusBadRequest {
			t.Fatalf("body=%s status=%d resp=%s", body, rr.Code, rr.Body.String())
		}
	}
}

func TestExerciseHandlerContractAndValidation(t *testing.T) {
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"choices":[{"message":{"content":"{\"prompt\":\"Tell me about yesterday.\",\"feedback\":\"Отлично, глагол went употреблён верно.\"}"}}]}`)
	}))

	bad := httptest.NewRecorder()
	newExerciseHandler(client).ServeHTTP(bad, httptest.NewRequest(http.MethodPost, "/v1/exercise", strings.NewReader(`{"issue":{}}`)))
	if bad.Code != http.StatusBadRequest {
		t.Fatalf("bad status=%d body=%s", bad.Code, bad.Body.String())
	}

	ok := httptest.NewRecorder()
	newExerciseHandler(client).ServeHTTP(ok, httptest.NewRequest(http.MethodPost, "/v1/exercise", strings.NewReader(`{"issue":{"quote":"I go yesterday","correction":"I went yesterday","explanation":"Past tense"},"answer":"Yesterday I went home."}`)))
	if ok.Code != http.StatusOK {
		t.Fatalf("ok status=%d body=%s", ok.Code, ok.Body.String())
	}
	var got ExerciseResponse
	if err := json.Unmarshal(ok.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Prompt == "" || got.Feedback == "" {
		t.Fatalf("exercise=%+v", got)
	}
}
