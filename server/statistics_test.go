package main

import (
	"strings"
	"testing"
)

func TestStatisticsRateUsesUserWordsAndSavedOwnerScopedReviews(t *testing.T) {
	userText := strings.TrimSpace(strings.Repeat("word ", 500))
	review := &ConversationReview{Corrections: []ReviewCorrection{
		{ID: "f1", SourceMessageID: "u1", Quote: "word", Category: "grammar"},
		{ID: "f2", SourceMessageID: "u1", Quote: "word", Category: "grammar"},
		{ID: "f3", SourceMessageID: "u1", Quote: "word", Category: "grammar"},
		{ID: "f4", SourceMessageID: "u1", Quote: "word", Category: "grammar"},
		{ID: "f5", SourceMessageID: "u1", Quote: "word", Category: "grammar"},
		{ID: "f5", SourceMessageID: "u1", Quote: "word", Category: "grammar"},
		{ID: "buddy-source", SourceMessageID: "b1", Quote: "word", Category: "grammar"},
		{ID: "invalid-quote", SourceMessageID: "u1", Quote: "not present", Category: "grammar"},
		{ID: "invalid-category", SourceMessageID: "u1", Quote: "word", Category: "invented"},
	}}
	conversation := SavedReviewSnapshot{
		OwnerAccountID: "account-a", ConversationID: "conversation-1", Saved: true,
		Turns: []ReviewTurn{
			{ID: "u1", Role: "user", Text: userText},
			{ID: "u1", Role: "user", Text: strings.Repeat("duplicate ", 100)},
			{ID: "b1", Role: "buddy", Text: strings.Repeat("buddy ", 1000)},
		},
		Review: review,
	}
	otherOwner := conversation
	otherOwner.OwnerAccountID, otherOwner.ConversationID = "account-b", "conversation-other-owner"
	unsaved := conversation
	unsaved.ConversationID, unsaved.Saved = "conversation-unsaved", false
	deleted := conversation
	deleted.ConversationID, deleted.Deleted = "conversation-deleted", true
	stats := aggregateSavedReviewStatistics("account-a", []SavedReviewSnapshot{conversation, conversation, otherOwner, unsaved, deleted})
	grammar := stats[0]
	if grammar.Category != "grammar" || grammar.FindingCount != 5 || grammar.UserWordCount != 500 || !grammar.RateAvailable || grammar.RatePer100Words != 1 {
		t.Fatalf("grammar stats = %+v", grammar)
	}
	if stats[1].FindingCount != 0 || stats[1].UserWordCount != 500 || stats[1].RatePer100Words != 0 {
		t.Fatalf("zero category stats = %+v", stats[1])
	}
}

func TestStatisticsUnicodeWordCounterAndRateFormula(t *testing.T) {
	if got := countStatisticsWords("I enjoy hiking, don't stop; café-latte 中文"); got != 8 {
		t.Fatalf("word count=%d, want 8", got)
	}
	for _, test := range []struct {
		findings int
		words    int
		want     float64
	}{{5, 500, 1}, {5, 50, 10}} {
		got, available := errorRatePer100Words(test.findings, test.words)
		if !available || got != test.want {
			t.Errorf("rate(%d/%d)=%v available=%t, want %v", test.findings, test.words, got, available, test.want)
		}
	}
	if _, available := errorRatePer100Words(0, 0); available {
		t.Fatal("zero denominator must not report a rate")
	}
}
