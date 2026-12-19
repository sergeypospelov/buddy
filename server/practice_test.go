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

type practiceGeneratorStub struct {
	prompt        string
	feedback      PracticeFeedback
	err           error
	generateCalls int
	evaluateCalls int
	finding       PracticeFinding
	target        string
	attempt       int
	previous      string
	answer        string
}

func (stub *practiceGeneratorStub) GeneratePractice(_ context.Context, finding PracticeFinding, target string, attempt int, previous string) (string, error) {
	stub.generateCalls++
	stub.finding, stub.target, stub.attempt, stub.previous = finding, target, attempt, previous
	return stub.prompt, stub.err
}

func (stub *practiceGeneratorStub) EvaluatePractice(_ context.Context, finding PracticeFinding, target, _ string, answer string, attempt int) (PracticeFeedback, error) {
	stub.evaluateCalls++
	stub.finding, stub.target, stub.answer, stub.attempt = finding, target, answer, attempt
	return stub.feedback, stub.err
}

func validPracticeFindingFixture() PracticeFinding {
	return PracticeFinding{ID: "0123456789abcdef0123456789abcdef", SourceMessageID: "message-4", Category: "tense_consistency", Quote: "I go yesterday", Correction: "I went yesterday", Explanation: "Use the past form with yesterday."}
}

func TestPracticeExerciseCreatesPastTensePromptAndRetryKeepsFinding(t *testing.T) {
	finding := validPracticeFindingFixture()
	generator := &practiceGeneratorStub{prompt: "Tell me about what you did yesterday."}
	recorder := httptest.NewRecorder()
	newPracticeExerciseHandler(generator).ServeHTTP(recorder, practiceJSONRequest(t, "/v1/practice/exercises", map[string]any{"finding": finding}))
	if recorder.Code != http.StatusOK || generator.generateCalls != 1 || generator.target != "past_tense" || generator.attempt != 1 || generator.previous != "" {
		t.Fatalf("start status=%d generator=%+v body=%s", recorder.Code, generator, recorder.Body.String())
	}
	var first PracticeExercise
	if err := json.Unmarshal(recorder.Body.Bytes(), &first); err != nil {
		t.Fatal(err)
	}
	if !practiceExerciseIDPattern.MatchString(first.ExerciseID) || first.TargetSkill != "past_tense" || first.Attempt != 1 || first.Prompt != generator.prompt {
		t.Fatalf("exercise=%+v", first)
	}
	generator.prompt = "What did you do last weekend?"
	recorder = httptest.NewRecorder()
	newPracticeExerciseHandler(generator).ServeHTTP(recorder, practiceJSONRequest(t, "/v1/practice/exercises", map[string]any{
		"finding": finding, "target_skill": first.TargetSkill, "exercise_id": first.ExerciseID, "attempt": 2, "previous_prompt": first.Prompt,
	}))
	var retry PracticeExercise
	if err := json.Unmarshal(recorder.Body.Bytes(), &retry); err != nil {
		t.Fatal(err)
	}
	if recorder.Code != http.StatusOK || retry.ExerciseID != first.ExerciseID || retry.TargetSkill != first.TargetSkill || retry.Attempt != 2 || generator.previous != first.Prompt {
		t.Fatalf("retry status=%d exercise=%+v generator=%+v body=%s", recorder.Code, retry, generator, recorder.Body.String())
	}
}

func TestPracticeAttemptReturnsFeedbackForSameSkill(t *testing.T) {
	finding := validPracticeFindingFixture()
	answer := "Yesterday I visited my friend."
	generator := &practiceGeneratorStub{feedback: PracticeFeedback{TargetSkill: "past_tense", Status: "applied", EvidenceQuote: "I visited my friend", Explanation: "You used a past-tense verb for the completed visit."}}
	body := map[string]any{"exercise_id": "abcdefghijklmnopqrstuvwx", "finding": finding, "target_skill": "past_tense", "prompt": "Tell me about what you did yesterday.", "attempt": 1, "answer": answer}
	recorder := httptest.NewRecorder()
	newPracticeAttemptHandler(generator).ServeHTTP(recorder, practiceJSONRequest(t, "/v1/practice/exercises/abcdefghijklmnopqrstuvwx/attempts", body))
	var response PracticeAttemptResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if recorder.Code != http.StatusOK || generator.evaluateCalls != 1 || generator.target != "past_tense" || generator.answer != answer || response.ExerciseID != body["exercise_id"] || response.Attempt != 1 || response.Feedback.Status != "applied" || !response.CanRetry {
		t.Fatalf("status=%d response=%+v generator=%+v body=%s", recorder.Code, response, generator, recorder.Body.String())
	}
}

func TestPracticeRejectsUnsupportedOrMismatchedFindingContext(t *testing.T) {
	finding := validPracticeFindingFixture()
	generator := &practiceGeneratorStub{prompt: "Try again."}
	tests := []map[string]any{
		{"finding": map[string]any{"finding_id": "bad", "source_message_id": finding.SourceMessageID, "category": finding.Category, "quote": finding.Quote, "correction": finding.Correction}},
		{"finding": map[string]any{"finding_id": finding.ID, "source_message_id": finding.SourceMessageID, "category": "other", "quote": finding.Quote, "correction": finding.Correction}},
		{"finding": finding, "target_skill": "word_choice"},
		{"finding": finding, "unknown": true},
	}
	for index, body := range tests {
		recorder := httptest.NewRecorder()
		newPracticeExerciseHandler(generator).ServeHTTP(recorder, practiceJSONRequest(t, "/v1/practice/exercises", body))
		if recorder.Code != http.StatusBadRequest {
			t.Errorf("case %d status=%d body=%s", index, recorder.Code, recorder.Body.String())
		}
	}
	if generator.generateCalls != 0 {
		t.Fatalf("invalid requests reached generator %d times", generator.generateCalls)
	}
}

func TestPracticeProviderFailuresAndUnsupportedEvidenceAreRetryableErrors(t *testing.T) {
	finding := validPracticeFindingFixture()
	generator := &practiceGeneratorStub{err: context.DeadlineExceeded}
	recorder := httptest.NewRecorder()
	newPracticeExerciseHandler(generator).ServeHTTP(recorder, practiceJSONRequest(t, "/v1/practice/exercises", map[string]any{"finding": finding}))
	if recorder.Code != http.StatusBadGateway {
		t.Fatalf("generation error status=%d", recorder.Code)
	}
	generator = &practiceGeneratorStub{feedback: PracticeFeedback{TargetSkill: "past_tense", Status: "applied", EvidenceQuote: "invented quote", Explanation: "You used a past tense."}}
	recorder = httptest.NewRecorder()
	newPracticeAttemptHandler(generator).ServeHTTP(recorder, practiceJSONRequest(t, "/v1/practice/exercises/abcdefghijklmnopqrstuvwx/attempts", map[string]any{
		"exercise_id": "abcdefghijklmnopqrstuvwx", "finding": finding, "target_skill": "past_tense", "prompt": "Tell me about yesterday.", "attempt": 1, "answer": "Yesterday I walked."}))
	if recorder.Code != http.StatusBadGateway {
		t.Fatalf("unsupported evidence status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestPracticeRequestSizeLimit(t *testing.T) {
	body := `{"finding":{"finding_id":"0123456789abcdef0123456789abcdef","source_message_id":"u1","category":"tense_consistency","quote":"` + strings.Repeat("x", maxPracticeBody) + `","correction":"went"}}`
	recorder := httptest.NewRecorder()
	newPracticeExerciseHandler(&practiceGeneratorStub{}).ServeHTTP(recorder, practiceJSONRequestRaw("/v1/practice/exercises", body))
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("oversize status=%d", recorder.Code)
	}
}

func TestGroqPracticeUsesFindingAndReturnsStructuredTargetFeedback(t *testing.T) {
	responses := []string{
		`{"target_skill":"past_tense","prompt":"Tell me about what you did yesterday."}`,
		`{"target_skill":"past_tense","status":"applied","evidence_quote":"Yesterday I walked by the river.","explanation":"You used a past form for the completed event."}`,
	}
	var payloads []struct {
		Messages []struct {
			Role    string `json:"role"`
			Content string `json:"content"`
		} `json:"messages"`
	}
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/openai/v1/chat/completions" {
			t.Errorf("path = %q", r.URL.Path)
		}
		var payload struct {
			Messages []struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		payloads = append(payloads, payload)
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":`+mustJSON(t, responses[len(payloads)-1])+`}}]}`)
	}))
	finding := validPracticeFindingFixture()
	prompt, err := client.GeneratePractice(context.Background(), finding, "past_tense", 1, "")
	if err != nil || prompt != "Tell me about what you did yesterday." {
		t.Fatalf("prompt=%q err=%v", prompt, err)
	}
	answer := "Yesterday I walked by the river."
	feedback, err := client.EvaluatePractice(context.Background(), finding, "past_tense", prompt, answer, 1)
	if err != nil || feedback.TargetSkill != "past_tense" || feedback.Status != "applied" || feedback.EvidenceQuote != answer {
		t.Fatalf("feedback=%+v err=%v", feedback, err)
	}
	if len(payloads) != 2 || !strings.Contains(payloads[0].Messages[0].Content, "past_tense") || !strings.Contains(payloads[0].Messages[1].Content, finding.ID) || !strings.Contains(payloads[1].Messages[0].Content, "Evaluate only") || !strings.Contains(payloads[1].Messages[1].Content, answer) {
		t.Fatalf("practice prompts = %+v", payloads)
	}
}

func mustJSON(t *testing.T, value any) string {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func practiceJSONRequest(t *testing.T, path string, body any) *http.Request {
	t.Helper()
	encoded, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	return practiceJSONRequestRaw(path, string(encoded))
}

func practiceJSONRequestRaw(path, body string) *http.Request {
	request := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	return request
}
