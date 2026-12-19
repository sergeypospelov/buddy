//go:build groq_smoke

package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGroqSpeechDifficultySamples(t *testing.T) {
	key := os.Getenv("GROQ_API_KEY")
	if key == "" {
		t.Skip("set GROQ_API_KEY explicitly to opt in")
	}
	groq := NewGroq(key)
	for _, question := range []string{
		"What do you like about autumn?",
		"What makes a good weekend trip?",
	} {
		for _, difficulty := range []speechDifficulty{simpleSpeech, advancedSpeech} {
			reply, err := groq.Reply(context.Background(), nil, question, turnOptions{difficulty: difficulty, partner: buddyPartner})
			if err != nil {
				t.Fatalf("%s response for %q: %v", difficulty, question, err)
			}
			t.Logf("%s | %s | %s", question, difficulty, reply)
		}
	}
}

func TestGroqElectronWebMOpusSmoke(t *testing.T) {
	key := os.Getenv("GROQ_API_KEY")
	if key == "" {
		t.Skip("set GROQ_API_KEY explicitly to opt in")
	}
	fixture := filepath.Join("testdata", "electron-synthetic.webm")
	audio, err := os.ReadFile(fixture)
	if err != nil {
		t.Fatalf("missing Electron MediaRecorder fixture %s: capture it with the documented command; no converted audio is accepted: %v", fixture, err)
	}
	if len(audio) < 4 || string(audio[:4]) != "\x1a\x45\xdf\xa3" {
		t.Fatalf("fixture is not a WebM container")
	}
	groq := NewGroq(key)
	transcript, err := groq.Transcribe(context.Background(), audio)
	if err != nil {
		t.Fatal(err)
	}
	lowerTranscript := strings.ToLower(transcript.Text)
	if !strings.Contains(lowerTranscript, "guitar") && !strings.Contains(lowerTranscript, "play") {
		t.Fatal("transcript did not contain an expected phrase word")
	}
	if _, err := groq.Reply(context.Background(), nil, transcript.Text, turnOptions{difficulty: simpleSpeech, partner: buddyPartner}); err != nil {
		t.Fatal(err)
	}
}

func TestGroqConversationReviewSamples(t *testing.T) {
	key := os.Getenv("GROQ_API_KEY")
	if key == "" {
		t.Skip("set GROQ_API_KEY explicitly to opt in")
	}
	groq := NewGroq(key)
	mistake := "Yesterday I go to the park"
	for _, transcript := range []string{mistake, "I went to the park yesterday because I wanted some fresh air."} {
		transcripts := []string{transcript}
		review, err := groq.Review(context.Background(), transcripts)
		if err != nil || !review.valid(transcripts) {
			t.Fatalf("invalid review for %q: %+v, %v", transcript, review, err)
		}
		t.Logf("%q: strength=%+v corrections=%+v", transcript, review.Strength, review.Corrections)
		if transcript == mistake {
			answer, err := groq.ExplainReview(context.Background(), reviewFollowUp{
				Transcripts: transcripts, Review: review, Question: "Почему здесь нужно went, а не go?",
			})
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("Follow-up: %s", answer)
		}
	}
}
