package main

import (
	"regexp"
	"strings"
)

var statisticsWordPattern = regexp.MustCompile(`[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*`)

var reviewErrorCategories = []string{"grammar", "tense_consistency", "vocabulary", "coherence", "other"}

type SavedReviewSnapshot struct {
	OwnerAccountID string
	ConversationID string
	Saved          bool
	Deleted        bool
	Turns          []ReviewTurn
	Review         *ConversationReview
}

type ErrorCategoryStatistics struct {
	Category        string  `json:"category"`
	FindingCount    int     `json:"finding_count"`
	UserWordCount   int     `json:"user_word_count"`
	RatePer100Words float64 `json:"rate_per_100_words,omitempty"`
	RateAvailable   bool    `json:"rate_available"`
}

func aggregateSavedReviewStatistics(ownerAccountID string, conversations []SavedReviewSnapshot) []ErrorCategoryStatistics {
	counts := make(map[string]int, len(reviewErrorCategories))
	for _, category := range reviewErrorCategories {
		counts[category] = 0
	}
	var userWords int
	seenConversations := make(map[string]struct{}, len(conversations))
	for _, conversation := range conversations {
		if !conversation.Saved || conversation.Deleted || conversation.Review == nil || conversation.OwnerAccountID != ownerAccountID || conversation.ConversationID == "" {
			continue
		}
		if _, duplicate := seenConversations[conversation.ConversationID]; duplicate {
			continue
		}
		seenConversations[conversation.ConversationID] = struct{}{}
		seenTurns := make(map[string]struct{}, len(conversation.Turns))
		userTurnText := make(map[string]string, len(conversation.Turns))
		for _, turn := range conversation.Turns {
			if turn.Role != "user" || turn.ID == "" {
				continue
			}
			if _, duplicate := seenTurns[turn.ID]; duplicate {
				continue
			}
			seenTurns[turn.ID] = struct{}{}
			userWords += countStatisticsWords(turn.Text)
			userTurnText[turn.ID] = turn.Text
		}
		seenFindings := make(map[string]struct{}, len(conversation.Review.Corrections))
		for _, finding := range conversation.Review.Corrections {
			sourceText, hasUserSource := userTurnText[finding.SourceMessageID]
			if _, knownCategory := counts[finding.Category]; !knownCategory || finding.ID == "" || !hasUserSource || strings.TrimSpace(finding.Quote) == "" || !strings.Contains(sourceText, finding.Quote) {
				continue
			}
			if _, duplicate := seenFindings[finding.ID]; duplicate {
				continue
			}
			seenFindings[finding.ID] = struct{}{}
			counts[finding.Category]++
		}
	}
	result := make([]ErrorCategoryStatistics, 0, len(reviewErrorCategories))
	for _, category := range reviewErrorCategories {
		row := ErrorCategoryStatistics{Category: category, FindingCount: counts[category], UserWordCount: userWords}
		if rate, available := errorRatePer100Words(row.FindingCount, userWords); available {
			row.RateAvailable = true
			row.RatePer100Words = rate
		}
		result = append(result, row)
	}
	return result
}

func countStatisticsWords(text string) int {
	return len(statisticsWordPattern.FindAllString(text, -1))
}

func errorRatePer100Words(findings, userWords int) (float64, bool) {
	if findings < 0 || userWords <= 0 {
		return 0, false
	}
	return 100 * float64(findings) / float64(userWords), true
}
