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

type fakePractice struct {
	fakeAI
	task             string
	success          bool
	feedback         string
	gotTask, gotText string
	feedbackCalls    int
}

func (f *fakePractice) PracticeTask(_ context.Context, m ReviewMistake) (string, error) {
	return f.task, nil
}

func (f *fakePractice) PracticeFeedback(_ context.Context, m ReviewMistake, task, transcript string) (bool, string, error) {
	f.feedbackCalls++
	f.gotTask, f.gotText = task, transcript
	return f.success, f.feedback, nil
}

var goMistake = ReviewMistake{Quote: "I go", Correction: "I went", Explanation: "Past Simple"}

func TestPracticeTask(t *testing.T) {
	fake := &fakePractice{task: " Tell me about yesterday. "}
	body, _ := json.Marshal(map[string]any{"mistake": goMistake})
	req := httptest.NewRequest(http.MethodPost, "/v1/practice/task", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rr := httptest.NewRecorder()
	newPracticeTaskHandler(fake).ServeHTTP(rr, req)
	if rr.Code != 200 || !strings.Contains(rr.Body.String(), `"task":"Tell me about yesterday."`) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}

	req = httptest.NewRequest(http.MethodPost, "/v1/practice/task", strings.NewReader(`{"mistake":{"quote":""}}`))
	req.Header.Set("Content-Type", "application/json")
	rr = httptest.NewRecorder()
	newPracticeTaskHandler(fake).ServeHTTP(rr, req)
	if rr.Code != 400 {
		t.Fatalf("empty mistake status=%d", rr.Code)
	}
}

func attemptRequest(t *testing.T, mistake, task string) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, _ := mw.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	part.Write([]byte("audio"))
	mw.WriteField("mistake", mistake)
	mw.WriteField("task", task)
	mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/v1/practice/attempt", &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	return req
}

func TestPracticeAttempt(t *testing.T) {
	encoded, _ := json.Marshal(goMistake)
	fake := &fakePractice{fakeAI: fakeAI{transcript: "Yesterday I went home"}, success: true, feedback: "Получилось."}
	rr := httptest.NewRecorder()
	newPracticeAttemptHandler(fake).ServeHTTP(rr, attemptRequest(t, string(encoded), "Tell me about yesterday."))
	var got PracticeAttempt
	json.Unmarshal(rr.Body.Bytes(), &got)
	if rr.Code != 200 || !got.Success || got.Transcript != "Yesterday I went home" || fake.gotTask != "Tell me about yesterday." {
		t.Fatalf("status=%d got=%+v", rr.Code, got)
	}

	for name, req := range map[string]*http.Request{
		"no task":     attemptRequest(t, string(encoded), " "),
		"bad mistake": attemptRequest(t, `{"quote":"x"}`, "task"),
	} {
		fake := &fakePractice{fakeAI: fakeAI{transcript: "x"}}
		rr := httptest.NewRecorder()
		newPracticeAttemptHandler(fake).ServeHTTP(rr, req)
		if rr.Code != 400 || len(fake.calls) != 0 {
			t.Fatalf("%s: status=%d calls=%v", name, rr.Code, fake.calls)
		}
	}

	silent := &fakePractice{fakeAI: fakeAI{transcript: "  "}}
	rr = httptest.NewRecorder()
	newPracticeAttemptHandler(silent).ServeHTTP(rr, attemptRequest(t, string(encoded), "task"))
	if rr.Code != 422 || silent.feedbackCalls != 0 {
		t.Fatalf("empty transcript status=%d feedback calls=%d", rr.Code, silent.feedbackCalls)
	}
}

func TestGroqPracticeFeedbackUsesStrictSchema(t *testing.T) {
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			Messages []struct{ Role, Content string } `json:"messages"`
			Format   struct {
				Type string `json:"type"`
			} `json:"response_format"`
		}
		json.NewDecoder(r.Body).Decode(&payload)
		if payload.Format.Type != "json_schema" || !strings.Contains(payload.Messages[1].Content, `Correction: "I went"`) || !strings.Contains(payload.Messages[1].Content, "Learner's answer: I go to school yesterday") {
			t.Fatalf("payload = %+v", payload)
		}
		content, _ := json.Marshal(`{"success":false,"feedback":"Нужно I went."}`)
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"choices":[{"message":{"content":`+string(content)+`}}]}`)
	}))
	ok, feedback, err := client.PracticeFeedback(context.Background(), goMistake, "Tell me about yesterday.", "I go to school yesterday")
	if err != nil || ok || feedback != "Нужно I went." {
		t.Fatalf("PracticeFeedback = %v %q %v", ok, feedback, err)
	}
}
