package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMapWordFeedbackUsesSpecificRepeatedOccurrence(t *testing.T) {
	text := "I like, like hiking"
	avgLogProb, noSpeech := -0.1, 0.01
	words := WordTranscript{Text: text, Duration: 2, Words: []TimedWord{
		{Text: "I", Start: 0, End: 0.1, AvgLogProb: &avgLogProb, NoSpeech: &noSpeech},
		{Text: "like", Start: 0.2, End: 0.4, AvgLogProb: &avgLogProb, NoSpeech: &noSpeech},
		{Text: "like", Start: 0.7, End: 0.95, AvgLogProb: &avgLogProb, NoSpeech: &noSpeech},
		{Text: "hiking", Start: 1, End: 1.4, AvgLogProb: &avgLogProb, NoSpeech: &noSpeech},
	}}
	result, err := mapWordFeedback("u1", text, text, "I like hiking", words)
	if err != nil {
		t.Fatal(err)
	}
	if result.SourceMessageID != "u1" || result.Word != "like" || result.TokenIndex != 2 || result.OccurrenceIndex != 1 || result.StartMs == nil || *result.StartMs != 700 || result.EndMs == nil || *result.EndMs != 950 || result.FullTurn || result.RecognitionUncertain {
		t.Fatalf("feedback = %+v", result)
	}
}

func TestMapWordFeedbackFallsBackWhenTranscriptOrTargetIsUnreliable(t *testing.T) {
	avgLogProb, noSpeech := -0.1, 0.01
	base := WordTranscript{Text: "I go yesterday", Duration: 2, Words: []TimedWord{
		{Text: "I", Start: 0, End: 0.1, AvgLogProb: &avgLogProb, NoSpeech: &noSpeech},
		{Text: "go", Start: 0.2, End: 0.4, AvgLogProb: &avgLogProb, NoSpeech: &noSpeech},
		{Text: "yesterday", Start: 0.5, End: 0.9, AvgLogProb: &avgLogProb, NoSpeech: &noSpeech},
	}}
	tests := []struct {
		name string
		edit func(*WordTranscript)
	}{
		{name: "transcript disagreement", edit: func(value *WordTranscript) { value.Text = "I go on yesterday" }},
		{name: "missing boundary", edit: func(value *WordTranscript) { value.Words[1].End = 0 }},
		{name: "out of duration", edit: func(value *WordTranscript) { value.Words[1].End = 2.1 }},
		{name: "nonfinite duration", edit: func(value *WordTranscript) { value.Duration = math.Inf(1) }},
		{name: "low confidence", edit: func(value *WordTranscript) { low := -0.8; value.Words[1].AvgLogProb = &low }},
		{name: "speech probability", edit: func(value *WordTranscript) { high := 0.8; value.Words[1].NoSpeech = &high }},
		{name: "no word confidence", edit: func(value *WordTranscript) { value.Words[1].AvgLogProb = nil }},
		{name: "multiple changed words", edit: func(*WordTranscript) {}},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			value := base
			value.Words = append([]TimedWord(nil), base.Words...)
			test.edit(&value)
			correction := "I went yesterday"
			if test.name == "multiple changed words" {
				correction = "They walked last week"
			}
			result, err := mapWordFeedback("u1", "I go yesterday", "I go yesterday", correction, value)
			if err != nil {
				t.Fatal(err)
			}
			if !result.FullTurn || !result.RecognitionUncertain || result.StartMs != nil || result.EndMs != nil {
				t.Fatalf("unreliable feedback = %+v", result)
			}
		})
	}
}

func TestMapWordFeedbackFallsBackWhenQuoteOccurrenceIsAmbiguous(t *testing.T) {
	result, err := mapWordFeedback("u1", "I go yesterday. I go yesterday.", "I go yesterday", "I went yesterday", WordTranscript{})
	if err != nil {
		t.Fatal(err)
	}
	if result.SourceMessageID != "u1" || !result.FullTurn || !result.RecognitionUncertain || result.Word != "" || result.StartMs != nil || result.EndMs != nil {
		t.Fatalf("ambiguous quote feedback = %+v", result)
	}
}

type wordTranscriberStub struct {
	result WordTranscript
	err    error
	audio  []byte
	calls  int
}

func (stub *wordTranscriberStub) TranscribeWords(_ context.Context, audio []byte) (WordTranscript, error) {
	stub.calls++
	stub.audio = append([]byte(nil), audio...)
	return stub.result, stub.err
}

func TestWordFeedbackHandlerReturnsOnlyTheRequestedAudioEvidence(t *testing.T) {
	avgLogProb, noSpeech := -0.1, 0.01
	provider := &wordTranscriberStub{result: WordTranscript{Text: "I go yesterday", Duration: 2, Words: []TimedWord{
		{Text: "I", Start: 0, End: 0.1, AvgLogProb: &avgLogProb, NoSpeech: &noSpeech},
		{Text: "go", Start: 0.2, End: 0.4, AvgLogProb: &avgLogProb, NoSpeech: &noSpeech},
		{Text: "yesterday", Start: 0.5, End: 0.9, AvgLogProb: &avgLogProb, NoSpeech: &noSpeech},
	}}}
	recorder := httptest.NewRecorder()
	newWordFeedbackHandler(provider).ServeHTTP(recorder, wordFeedbackRequest(t, "u1", "I go yesterday", "I go yesterday", "I went yesterday", []byte("source recording")))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var result WordFeedback
	if err := json.Unmarshal(recorder.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if provider.calls != 1 || string(provider.audio) != "source recording" || result.SourceMessageID != "u1" || result.StartMs == nil || result.FullTurn {
		t.Fatalf("provider=%+v result=%+v", provider, result)
	}
	if strings.Contains(recorder.Header().Get("Cache-Control"), "public") || !strings.Contains(recorder.Header().Get("Cache-Control"), "no-store") {
		t.Fatalf("cache control = %q", recorder.Header().Get("Cache-Control"))
	}
}

func TestWordFeedbackHandlerRejectsBadQuoteAndProviderFailure(t *testing.T) {
	provider := &wordTranscriberStub{err: errors.New("provider failed")}
	recorder := httptest.NewRecorder()
	newWordFeedbackHandler(provider).ServeHTTP(recorder, wordFeedbackRequest(t, "u1", "I go yesterday", "not in turn", "I went", []byte("audio")))
	if recorder.Code != http.StatusBadRequest || provider.calls != 0 {
		t.Fatalf("status=%d provider calls=%d", recorder.Code, provider.calls)
	}
	provider = &wordTranscriberStub{err: errors.New("provider failed")}
	recorder = httptest.NewRecorder()
	newWordFeedbackHandler(provider).ServeHTTP(recorder, wordFeedbackRequest(t, "u1", "I go yesterday", "I go yesterday", "I went yesterday", []byte("audio")))
	if recorder.Code != http.StatusBadGateway {
		t.Fatalf("provider error status=%d", recorder.Code)
	}
}

func wordFeedbackRequest(t *testing.T, messageID, transcript, quote, correction string, audio []byte) *http.Request {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	for key, value := range map[string]string{"message_id": messageID, "transcript": transcript, "quote": quote, "correction": correction} {
		if err := writer.WriteField(key, value); err != nil {
			t.Fatal(err)
		}
	}
	part, err := writer.CreateFormFile("audio", "recording.webm")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(audio); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/v1/reviews/words", &body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	return request
}
