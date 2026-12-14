package main

import (
	"bytes"
	"context"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type fakePractice struct {
	fakeAI
	task         string
	success      bool
	feedback     string
	gotMistake   ReviewMistake
	gotTask      string
	gotAnswer    string
	taskCalls    int
	attemptCalls int
}

func (f *fakePractice) PracticeTask(_ context.Context, mistake ReviewMistake) (string, error) {
	f.taskCalls++
	f.gotMistake = mistake
	return f.task, nil
}

func (f *fakePractice) PracticeFeedback(_ context.Context, mistake ReviewMistake, task, transcript string) (bool, string, error) {
	f.attemptCalls++
	f.gotMistake = mistake
	f.gotTask = task
	f.gotAnswer = transcript
	return f.success, f.feedback, nil
}

func practiceTaskRequest(body string) *http.Request {
	req := httptest.NewRequest(http.MethodPost, "/v1/practice/task", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	return req
}

func TestPracticeTaskHandler(t *testing.T) {
	fake := &fakePractice{task: "Tell me about yesterday."}
	rr := httptest.NewRecorder()
	newPracticeTaskHandler(fake).ServeHTTP(rr, practiceTaskRequest(`{"mistake":{"quote":"I go","correction":"I went","explanation":"Past tense."}}`))
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var got map[string]string
	json.Unmarshal(rr.Body.Bytes(), &got)
	if got["task"] != fake.task || fake.taskCalls != 1 || fake.gotMistake.Correction != "I went" {
		t.Fatalf("response=%v fake=%+v", got, fake)
	}
	for _, body := range []string{`{}`, `{"mistake":{"quote":"same","correction":"same"}}`, `{`} {
		rr = httptest.NewRecorder()
		newPracticeTaskHandler(fake).ServeHTTP(rr, practiceTaskRequest(body))
		if rr.Code != http.StatusBadRequest {
			t.Fatalf("body %s: status=%d", body, rr.Code)
		}
	}
}

func practiceAttemptRequest(t *testing.T, audio []byte, mistake, task string) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, err := mw.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	if err != nil {
		t.Fatal(err)
	}
	part.Write(audio)
	if mistake != "" {
		mw.WriteField("mistake", mistake)
	}
	if task != "" {
		mw.WriteField("task", task)
	}
	mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/v1/practice/attempt", &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	return req
}

func TestPracticeAttemptHandler(t *testing.T) {
	fake := &fakePractice{
		fakeAI:   fakeAI{transcript: "I went to the park.", reply: "unused"},
		success:  true,
		feedback: "Получилось.",
	}
	mistake := `{"quote":"I go","correction":"I went","explanation":"Past tense."}`
	rr := httptest.NewRecorder()
	newPracticeAttemptHandler(fake).ServeHTTP(rr, practiceAttemptRequest(t, []byte("audio"), mistake, "Tell me about yesterday."))
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var got PracticeAttempt
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if !got.Success || got.Transcript != "I went to the park." || got.Feedback != "Получилось." {
		t.Fatalf("attempt=%+v", got)
	}
	if fake.attemptCalls != 1 || fake.gotTask != "Tell me about yesterday." || fake.gotAnswer != "I went to the park." || fake.gotMistake.Quote != "I go" {
		t.Fatalf("fake=%+v", fake)
	}

	for _, tc := range []struct {
		name          string
		audio         []byte
		mistake, task string
	}{
		{"missing audio", nil, mistake, "Task"},
		{"missing task", []byte("audio"), mistake, ""},
		{"bad mistake", []byte("audio"), `{}`, "Task"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rr := httptest.NewRecorder()
			newPracticeAttemptHandler(fake).ServeHTTP(rr, practiceAttemptRequest(t, tc.audio, tc.mistake, tc.task))
			if rr.Code != http.StatusBadRequest {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
		})
	}
}

func TestPracticeAttemptEmptyTranscript(t *testing.T) {
	fake := &fakePractice{fakeAI: fakeAI{transcript: "   "}, feedback: "never"}
	rr := httptest.NewRecorder()
	newPracticeAttemptHandler(fake).ServeHTTP(rr, practiceAttemptRequest(t, []byte("audio"), `{"quote":"I go","correction":"I went","explanation":"Past tense."}`, "Task"))
	if rr.Code != http.StatusUnprocessableEntity || fake.attemptCalls != 0 {
		t.Fatalf("status=%d calls=%d body=%s", rr.Code, fake.attemptCalls, rr.Body.String())
	}
}
