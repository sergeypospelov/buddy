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

type fakeReviewGenerator struct {
	result ConversationReview
	err    error
	calls  int
	turns  []ReviewTurn
}

func (f *fakeReviewGenerator) Review(_ context.Context, turns []ReviewTurn) (ConversationReview, error) {
	f.calls++
	f.turns = append([]ReviewTurn(nil), turns...)
	return f.result, f.err
}

func validReviewFixture() ConversationReview {
	return ConversationReview{
		PositiveExample: ReviewExample{SourceMessageID: "u1", Quote: "I enjoy hiking", Explanation: "The phrase is clear and natural."},
		Corrections:     []ReviewCorrection{{SourceMessageID: "u1", Quote: "I go yesterday", Correction: "I went yesterday", Explanation: "Use the past form for yesterday.", Category: "tense_consistency"}},
	}
}

func TestReviewHandlerReturnsOnlySourceGroundedExamples(t *testing.T) {
	generator := &fakeReviewGenerator{result: validReviewFixture()}
	body := `{"turns":[{"message_id":"u1","role":"user","text":"I enjoy hiking. I go yesterday."},{"message_id":"b1","role":"buddy","text":"Sounds good!"}]}`
	recorder := httptest.NewRecorder()
	newReviewHandler(generator).ServeHTTP(recorder, reviewRequestForTest(body))
	if recorder.Code != http.StatusOK || generator.calls != 1 || len(generator.turns) != 2 {
		t.Fatalf("status=%d calls=%d turns=%+v body=%s", recorder.Code, generator.calls, generator.turns, recorder.Body.String())
	}
	if strings.Contains(recorder.Body.String(), `"message_id":"b1"`) {
		t.Fatalf("response unexpectedly includes source turn data: %s", recorder.Body.String())
	}
	if !strings.Contains(recorder.Body.String(), `"category":"tense_consistency"`) || !strings.Contains(recorder.Body.String(), `"id":"`) {
		t.Fatalf("response missing stable categorized finding: %s", recorder.Body.String())
	}
}

func TestReviewHandlerOmitsInvalidCorrectionsAndRejectsUnusablePositive(t *testing.T) {
	result := validReviewFixture()
	result.Corrections = append(result.Corrections,
		ReviewCorrection{SourceMessageID: "buddy", Quote: "I said this", Correction: "No", Explanation: "unsupported", Category: "grammar"},
		ReviewCorrection{SourceMessageID: "u1", Quote: "I enjoy hiking", Correction: "No", Explanation: "unsupported", Category: "made_up"},
	)
	generator := &fakeReviewGenerator{result: result}
	body := `{"turns":[{"message_id":"u1","role":"user","text":"I enjoy hiking. I go yesterday."},{"message_id":"buddy","role":"buddy","text":"Great."}]}`
	recorder := httptest.NewRecorder()
	newReviewHandler(generator).ServeHTTP(recorder, reviewRequestForTest(body))
	if recorder.Code != http.StatusOK || strings.Count(recorder.Body.String(), `"category":`) != 1 {
		t.Fatalf("invalid corrections were included or valid example rejected: status=%d body=%s", recorder.Code, recorder.Body.String())
	}

	result.PositiveExample.Quote = "I live near the sea"
	generator = &fakeReviewGenerator{result: result}
	recorder = httptest.NewRecorder()
	newReviewHandler(generator).ServeHTTP(recorder, reviewRequestForTest(body))
	if recorder.Code != http.StatusBadGateway || !strings.Contains(recorder.Body.String(), `"code":"review_unusable"`) {
		t.Fatalf("unsupported positive example was accepted: status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestReviewSupportsStableErrorCategories(t *testing.T) {
	for _, category := range []string{"grammar", "tense_consistency", "vocabulary", "coherence", "other"} {
		item := ReviewCorrection{SourceMessageID: "u1", Quote: "I go yesterday", Correction: "I went yesterday", Explanation: "The time is in the past.", Category: category}
		if !validCorrection(item, map[string]string{"u1": "I go yesterday"}) {
			t.Errorf("valid category %q was rejected", category)
		}
		first := reviewFindingID(item.SourceMessageID, item.Category, item.Quote)
		if first == "" || first != reviewFindingID(item.SourceMessageID, item.Category, item.Quote) || first == reviewFindingID(item.SourceMessageID, item.Category, "I like yesterday") {
			t.Errorf("category %q did not receive a stable finding ID", category)
		}
	}
}

func TestAssessmentCriteriaAreIndependentAndEvidenceAnchored(t *testing.T) {
	text := "I enjoy hiking and swimming. Yesterday I walked by the river. Tomorrow I will run."
	assessment := ReviewAssessment{
		Grammar:          scoredCriterion(4, "I enjoy hiking", "I walked by the river"),
		TenseConsistency: scoredCriterion(3, "Yesterday I walked by the river", "Tomorrow I will run"),
		Vocabulary:       scoredCriterion(4, "hiking", "swimming"),
		Coherence:        scoredCriterion(4, "I enjoy hiking and swimming", "Tomorrow I will run"),
	}
	assessment = validateAssessment(assessment, []ReviewTurn{{ID: "u1", Role: "user", Text: text}})
	if assessment.Grammar.Score == nil || assessment.TenseConsistency.Score == nil || assessment.Vocabulary.Score == nil || assessment.Coherence.Score == nil {
		t.Fatalf("well-supported criteria were suppressed: %+v", assessment)
	}

	assessment.Grammar.Evidence[1].Quote = "This wording is not in the source"
	assessment = validateAssessment(assessment, []ReviewTurn{{ID: "u1", Role: "user", Text: text}})
	if assessment.Grammar.Status != "insufficient_data" || assessment.Grammar.Score != nil {
		t.Fatalf("invalid grammar evidence retained its score: %+v", assessment.Grammar)
	}
	if assessment.TenseConsistency.Score == nil || assessment.Vocabulary.Score == nil || assessment.Coherence.Score == nil {
		t.Fatalf("one invalid criterion affected unrelated criteria: %+v", assessment)
	}
}

func TestShortSampleCanAssessOnlyVocabulary(t *testing.T) {
	assessment := ReviewAssessment{
		Grammar:          insufficientAssessment(),
		TenseConsistency: insufficientAssessment(),
		Vocabulary:       scoredCriterion(4, "hiking", "swimming"),
		Coherence:        insufficientAssessment(),
	}
	got := validateAssessment(assessment, []ReviewTurn{{ID: "u1", Role: "user", Text: "I enjoy hiking and swimming."}})
	if got.Vocabulary.Score == nil || got.Vocabulary.Status != "" {
		t.Fatalf("vocabulary score was not preserved: %+v", got.Vocabulary)
	}
	for name, criterion := range map[string]CriterionAssessment{
		"grammar": got.Grammar, "tense_consistency": got.TenseConsistency, "coherence": got.Coherence,
	} {
		if criterion.Status != "insufficient_data" || criterion.Score != nil {
			t.Errorf("%s = %+v, want insufficient_data", name, criterion)
		}
	}
}

func TestAssessmentAppliesCriterionSpecificEvidenceThresholds(t *testing.T) {
	assessment := ReviewAssessment{
		Grammar:          scoredCriterion(6, "I enjoy hiking", "I walk on weekends"),
		TenseConsistency: scoredCriterion(4, "I walked outside", "I will go again"),
		Vocabulary:       scoredCriterion(3, "hiking", "swimming"),
		Coherence:        scoredCriterion(3, "I like", "is fun"),
	}
	got := validateAssessment(assessment, []ReviewTurn{{ID: "u1", Role: "user", Text: "I enjoy hiking and swimming. I walked outside. I will go again. I like it. It is fun."}})
	if got.Grammar.Status != "insufficient_data" {
		t.Errorf("out-of-range score was accepted: %+v", got.Grammar)
	}
	if got.TenseConsistency.Status != "insufficient_data" {
		t.Errorf("tense score without explicit time references was accepted: %+v", got.TenseConsistency)
	}
	if got.Coherence.Status != "insufficient_data" {
		t.Errorf("disconnected short fragments were accepted as a narrative: %+v", got.Coherence)
	}
	if got.Vocabulary.Score == nil {
		t.Errorf("valid vocabulary evidence was suppressed: %+v", got.Vocabulary)
	}
}

func TestAssessmentContractAlwaysReturnsFourCriteria(t *testing.T) {
	got := validateAssessment(ReviewAssessment{}, []ReviewTurn{{ID: "u1", Role: "user", Text: "Hello."}})
	encoded, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{`"grammar"`, `"tense_consistency"`, `"vocabulary"`, `"coherence"`} {
		if !strings.Contains(string(encoded), key) || !strings.Contains(string(encoded), `"status":"insufficient_data"`) {
			t.Errorf("assessment contract missing %s: %s", key, encoded)
		}
	}
}

func TestAssessmentScoreWithoutEnoughEvidenceIsSuppressed(t *testing.T) {
	missingEvidence := scoredCriterion(4, "I enjoy hiking")
	got := validateCriterion(missingEvidence, map[string]string{"u1": "I enjoy hiking and swimming."}, false, false)
	if got.Status != "insufficient_data" || got.Score != nil {
		t.Fatalf("score with fewer than two evidence examples was accepted: %+v", got)
	}
}

func scoredCriterion(score int, quotes ...string) CriterionAssessment {
	evidence := make([]AssessmentEvidence, 0, len(quotes))
	for _, quote := range quotes {
		evidence = append(evidence, AssessmentEvidence{SourceMessageID: "u1", Quote: quote})
	}
	return CriterionAssessment{Score: &score, Evidence: evidence, Explanation: "The source evidence supports this criterion."}
}

func TestReviewHandlerRejectsMalformedRequestsBeforeCallingProvider(t *testing.T) {
	for _, body := range []string{
		`{"turns":[]}`,
		`{"turns":[{"message_id":"x","role":"user","text":"Hi"},{"message_id":"x","role":"user","text":"Again"}]}`,
		`{"turns":[{"message_id":"x","role":"user","text":"Hi"}],"owner_id":"someone-else"}`,
		`{"turns":[{"message_id":"x","role":"buddy","text":"Hi"}]}`,
	} {
		generator := &fakeReviewGenerator{result: validReviewFixture()}
		recorder := httptest.NewRecorder()
		newReviewHandler(generator).ServeHTTP(recorder, reviewRequestForTest(body))
		if recorder.Code != http.StatusBadRequest || generator.calls != 0 {
			t.Fatalf("body=%s status=%d calls=%d", body, recorder.Code, generator.calls)
		}
	}
}

func TestReviewHandlerProviderFailureIsRetryableAndDoesNotMutateDialogue(t *testing.T) {
	generator := &fakeReviewGenerator{err: context.DeadlineExceeded}
	recorder := httptest.NewRecorder()
	newReviewHandler(generator).ServeHTTP(recorder, reviewRequestForTest(`{"turns":[{"message_id":"u1","role":"user","text":"Hello."}]}`))
	if recorder.Code != http.StatusBadGateway || !strings.Contains(recorder.Body.String(), `"code":"upstream_error"`) || generator.calls != 1 {
		t.Fatalf("status=%d calls=%d body=%s", recorder.Code, generator.calls, recorder.Body.String())
	}
}

func TestReviewHandlerRejectsOversizedInput(t *testing.T) {
	generator := &fakeReviewGenerator{}
	recorder := httptest.NewRecorder()
	body := `{"turns":[{"message_id":"u1","role":"user","text":"` + strings.Repeat("a", maxReviewBody) + `"}]}`
	newReviewHandler(generator).ServeHTTP(recorder, reviewRequestForTest(body))
	if recorder.Code != http.StatusRequestEntityTooLarge || generator.calls != 0 {
		t.Fatalf("status=%d calls=%d", recorder.Code, generator.calls)
	}
}

func TestGroqReviewUsesOrderedTurnsAndParsesStructuredResponse(t *testing.T) {
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/openai/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer dummy-key" {
			t.Errorf("request = %s %s auth=%q", r.Method, r.URL, r.Header.Get("Authorization"))
		}
		var payload struct {
			Model    string `json:"model"`
			Messages []struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"messages"`
			ResponseFormat struct {
				Type string `json:"type"`
			} `json:"response_format"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		if payload.Model != chatModel || payload.ResponseFormat.Type != "json_object" || len(payload.Messages) != 2 {
			t.Errorf("review payload = %+v", payload)
		}
		if !strings.Contains(payload.Messages[0].Content, "two distinct exact evidence quotes") || !strings.Contains(payload.Messages[0].Content, "Assess each criterion independently") {
			t.Errorf("assessment rubric guidance missing from prompt: %s", payload.Messages[0].Content)
		}
		var turns []ReviewTurn
		if err := json.Unmarshal([]byte(payload.Messages[1].Content), &turns); err != nil || len(turns) != 2 || turns[0].ID != "u1" || turns[1].ID != "b1" {
			t.Errorf("review turn order = %+v err=%v", turns, err)
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"choices":[{"message":{"content":"{\"positive_example\":{\"source_message_id\":\"u1\",\"quote\":\"I enjoy hiking\",\"explanation\":\"Clear.\"},\"corrections\":[]}"}}]}`)
	}))
	defer server.Close()
	client := &Groq{apiKey: "dummy-key", baseURL: server.URL + "/openai/v1", client: server.Client()}
	result, err := client.Review(context.Background(), []ReviewTurn{
		{ID: "u1", Role: "user", Text: "I enjoy hiking."},
		{ID: "b1", Role: "buddy", Text: "Where do you hike?"},
	})
	if err != nil || result.PositiveExample.Quote != "I enjoy hiking" || len(result.Corrections) != 0 {
		t.Fatalf("Review = %+v, %v", result, err)
	}
}

func reviewRequestForTest(body string) *http.Request {
	r := httptest.NewRequest(http.MethodPost, "/v1/reviews", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	return r
}
