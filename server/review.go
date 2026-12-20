package main

import (
	"context"
	"strings"
)

type ReviewNote struct {
	Quote       string `json:"quote"`
	Explanation string `json:"explanation"`
}

type Correction struct {
	MessageIndex int    `json:"messageIndex"`
	Quote        string `json:"quote"`
	Correction   string `json:"correction"`
	Explanation  string `json:"explanation"`
	Category     string `json:"category"`
	Word         string `json:"word,omitempty"`
	StartMs      int    `json:"startMs,omitempty"`
	EndMs        int    `json:"endMs,omitempty"`
	Uncertain    bool   `json:"uncertain,omitempty"`
}

type Score struct {
	Criterion   string `json:"criterion"`
	Value       *int   `json:"value"`
	Evidence    string `json:"evidence,omitempty"`
	Explanation string `json:"explanation,omitempty"`
}

type Review struct {
	Praise      []ReviewNote `json:"praise"`
	Corrections []Correction `json:"corrections"`
	Scores      []Score      `json:"scores"`
}

type ReviewMessage struct {
	Role      string `json:"role"`
	Text      string `json:"text"`
	Words     []Word `json:"words,omitempty"`
	Uncertain bool   `json:"uncertain,omitempty"`
}

// CoachAI is the optional analysis half of the speech provider. The live
// dialogue endpoint keeps working when a provider only offers transcription
// and replies; the UI then reports that the review is unavailable.
type CoachAI interface {
	Review(context.Context, []ReviewMessage, []string) (Review, error)
	Practice(context.Context, string, string) (string, error)
	PracticeFeedback(context.Context, string, string, string) (string, error)
}

var reviewCriteria = []string{"grammar", "tense", "vocabulary", "cohesion"}

var reviewCategories = map[string]bool{
	"grammar": true, "tense": true, "vocabulary": true, "cohesion": true, "pronunciation": true,
}

// sanitizeReview protects the UI from model output that quotes text the user
// never said, invents an error, or points at a message outside the dialogue.
// wordInterval finds the occurrence of word that belongs to quote, not merely
// the first identical word in the message. Counting the words before the quote
// disambiguates a word that the user said twice.
func wordInterval(message ReviewMessage, quote, word string) (int, int) {
	word = strings.Trim(word, ".,!?;:\"")
	if word == "" || len(message.Words) == 0 {
		return 0, 0
	}
	text := message.Text
	quote = strings.TrimSpace(quote)
	ordinal := 0
	if quote != "" {
		if pos := strings.Index(strings.ToLower(text), strings.ToLower(quote)); pos >= 0 {
			ordinal = countWord(text[:pos], word)
			for _, field := range strings.Fields(quote) {
				if strings.EqualFold(strings.Trim(field, ".,!?;:\""), word) {
					break
				}
				if countWord(field, word) > 0 {
					ordinal += countWord(field, word)
				}
			}
		}
	}
	var matches []Word
	for _, candidate := range message.Words {
		if strings.EqualFold(strings.Trim(candidate.Text, ".,!?;:\""), word) {
			matches = append(matches, candidate)
		}
	}
	if len(matches) == 0 {
		return 0, 0
	}
	if ordinal >= len(matches) {
		ordinal = len(matches) - 1
	}
	return matches[ordinal].StartMs, matches[ordinal].EndMs
}

func countWord(text, word string) int {
	count := 0
	for _, field := range strings.Fields(text) {
		if strings.EqualFold(strings.Trim(field, ".,!?;:\""), word) {
			count++
		}
	}
	return count
}

func sanitizeReview(review Review, messages []ReviewMessage) Review {
	userTexts := make([]string, len(messages))
	for i, message := range messages {
		if message.Role == "user" {
			userTexts[i] = message.Text
		}
	}
	quotedInUser := func(quote string) bool {
		quote = strings.TrimSpace(quote)
		if quote == "" {
			return false
		}
		for _, text := range userTexts {
			if text != "" && strings.Contains(strings.ToLower(text), strings.ToLower(quote)) {
				return true
			}
		}
		return false
	}

	praise := review.Praise[:0]
	for _, note := range review.Praise {
		if quotedInUser(note.Quote) && strings.TrimSpace(note.Explanation) != "" {
			praise = append(praise, note)
		}
	}
	review.Praise = praise

	corrections := review.Corrections[:0]
	for _, item := range review.Corrections {
		if item.MessageIndex < 0 || item.MessageIndex >= len(messages) {
			continue
		}
		message := messages[item.MessageIndex]
		if message.Role != "user" || !strings.Contains(strings.ToLower(message.Text), strings.ToLower(strings.TrimSpace(item.Quote))) {
			continue
		}
		if strings.TrimSpace(item.Correction) == "" || strings.TrimSpace(item.Explanation) == "" {
			continue
		}
		if !reviewCategories[item.Category] {
			item.Category = "grammar"
		}
		// Word intervals are trusted only when they match a recognized word of
		// this message. Otherwise playback falls back to the whole recording.
		item.StartMs, item.EndMs = wordInterval(message, item.Quote, item.Word)
		if item.StartMs >= item.EndMs {
			item.Word = ""
		}
		if len(message.Words) == 0 || message.Uncertain {
			item.Uncertain = true
		}
		corrections = append(corrections, item)
	}
	review.Corrections = corrections
	if review.Praise == nil {
		review.Praise = []ReviewNote{}
	}
	if review.Corrections == nil {
		review.Corrections = []Correction{}
	}

	scores := make([]Score, 0, len(reviewCriteria))
	for _, criterion := range reviewCriteria {
		var found *Score
		for i := range review.Scores {
			if review.Scores[i].Criterion == criterion {
				found = &review.Scores[i]
				break
			}
		}
		if found == nil {
			scores = append(scores, Score{Criterion: criterion})
			continue
		}
		if found.Value != nil {
			// A score without a real quote from the user and an explanation is
			// not shown: the UI reports that there is not enough data instead.
			if !quotedInUser(found.Evidence) || strings.TrimSpace(found.Explanation) == "" {
				found.Value = nil
				found.Evidence = ""
				found.Explanation = ""
			} else {
				value := *found.Value
				if value < 0 {
					value = 0
				}
				if value > 100 {
					value = 100
				}
				found.Value = &value
			}
		}
		scores = append(scores, *found)
	}
	review.Scores = scores
	return review
}
