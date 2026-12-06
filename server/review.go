package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"unicode"
)

// Review is the post-conversation feedback on the user's English.
type Review struct {
	Highlight *ReviewHighlight  `json:"highlight"`
	Mistakes  []ReviewMistake   `json:"mistakes"`
	Criteria  []ReviewCriterion `json:"criteria"`
}

type ReviewHighlight struct {
	Quote       string `json:"quote"`
	Explanation string `json:"explanation"`
}

type ReviewMistake struct {
	Quote       string `json:"quote"`
	Correction  string `json:"correction"`
	Explanation string `json:"explanation"`
}

// ReviewCriterion is one scored aspect of speech. Score is 1..5, or nil when
// there is not enough evidence; Example is then empty.
type ReviewCriterion struct {
	ID          string `json:"id"`
	Score       *int   `json:"score"`
	Example     string `json:"example"`
	Explanation string `json:"explanation"`
}

// reviewCriteria is the fixed order of criteria returned to the client.
var reviewCriteria = []string{"grammar", "tense_consistency", "vocabulary", "coherence"}

// minWordsForScores is the amount of user speech below which no criterion is
// scored: a couple of short phrases say nothing about coherence or range.
const minWordsForScores = 15

// TurnReviewer is implemented by AI backends that can review a conversation.
type TurnReviewer interface {
	Review(context.Context, []DialogueMessage, string) (Review, error)
}

type reviewRequest struct {
	History []DialogueMessage `json:"history"`
	Opener  string            `json:"opener"`
}

func newReviewHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		req, err := parseReview(r)
		if err != nil {
			writeTurnError(w, err)
			return
		}
		reviewer, ok := ai.(TurnReviewer)
		if !ok {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		raw, err := reviewer.Review(r.Context(), req.History, strings.TrimSpace(req.Opener))
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(normalizeReview(raw, req.History))
	})
}

func parseReview(r *http.Request) (reviewRequest, error) {
	var req reviewRequest
	bad := turnError{"invalid_request", http.StatusBadRequest}
	if mediaType := strings.TrimSpace(strings.Split(r.Header.Get("Content-Type"), ";")[0]); mediaType != "application/json" {
		return req, bad
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxTurnHistory+1))
	if err != nil || len(body) > maxTurnHistory {
		return req, turnError{"request_too_large", http.StatusRequestEntityTooLarge}
	}
	if json.Unmarshal(body, &req) != nil || !validHistory(req.History) || len(req.Opener) > maxOpenerText {
		return req, bad
	}
	if len(userTexts(req.History)) == 0 {
		return req, bad
	}
	return req, nil
}

func userTexts(history []DialogueMessage) []string {
	var texts []string
	for _, message := range history {
		if message.Role == "user" {
			texts = append(texts, message.Text)
		}
	}
	return texts
}

// normalizeKey makes quote matching insensitive to case, spacing and edge
// punctuation, but not to wording.
func normalizeKey(text string) string {
	text = strings.ToLower(strings.Join(strings.Fields(text), " "))
	return strings.TrimFunc(text, func(r rune) bool { return unicode.IsPunct(r) || unicode.IsSpace(r) })
}

func quotedFromUser(quote string, texts []string) bool {
	key := normalizeKey(quote)
	if key == "" {
		return false
	}
	for _, text := range texts {
		if strings.Contains(normalizeKey(text), key) {
			return true
		}
	}
	return false
}

// normalizeReview drops anything the user did not actually say, so the review
// never shows an invented example, and always returns all criteria in order.
func normalizeReview(raw Review, history []DialogueMessage) Review {
	texts := userTexts(history)
	out := Review{Mistakes: []ReviewMistake{}, Criteria: []ReviewCriterion{}}
	if h := raw.Highlight; h != nil && quotedFromUser(h.Quote, texts) && strings.TrimSpace(h.Explanation) != "" {
		out.Highlight = &ReviewHighlight{Quote: strings.TrimSpace(h.Quote), Explanation: strings.TrimSpace(h.Explanation)}
	}
	for _, m := range raw.Mistakes {
		if !quotedFromUser(m.Quote, texts) || strings.TrimSpace(m.Correction) == "" || normalizeKey(m.Correction) == normalizeKey(m.Quote) {
			continue
		}
		out.Mistakes = append(out.Mistakes, ReviewMistake{Quote: strings.TrimSpace(m.Quote), Correction: strings.TrimSpace(m.Correction), Explanation: strings.TrimSpace(m.Explanation)})
	}
	words := 0
	for _, text := range texts {
		words += len(strings.Fields(text))
	}
	byID := map[string]ReviewCriterion{}
	for _, c := range raw.Criteria {
		if _, seen := byID[c.ID]; !seen {
			byID[c.ID] = c
		}
	}
	for _, id := range reviewCriteria {
		c, found := byID[id]
		scored := found && words >= minWordsForScores && c.Score != nil && *c.Score >= 1 && *c.Score <= 5 && quotedFromUser(c.Example, texts) && strings.TrimSpace(c.Explanation) != ""
		if !scored {
			out.Criteria = append(out.Criteria, ReviewCriterion{ID: id, Score: nil, Example: "", Explanation: ""})
			continue
		}
		score := *c.Score
		out.Criteria = append(out.Criteria, ReviewCriterion{ID: id, Score: &score, Example: strings.TrimSpace(c.Example), Explanation: strings.TrimSpace(c.Explanation)})
	}
	return out
}

const reviewPrompt = `You review a spoken English practice conversation between a learner and an AI partner. The learner's lines are speech transcripts, so ignore punctuation and capitalisation.

Return JSON only, matching the schema:
- "highlight": one phrase the learner said well, quoted EXACTLY as written in a learner line, with an explanation of what is good about it. If nothing stands out, use an empty quote and an empty explanation.
- "mistakes": real grammar or word-choice mistakes in the learner lines. "quote" is the shortest exact fragment from a learner line that contains the mistake, "correction" is the corrected fragment, "explanation" says why. Never invent mistakes and never quote the partner. Do not flag forms that are normal in informal spoken English (for example "than me" or "who did you see"). If there are no mistakes, return an empty array.
- "criteria": exactly four items with ids grammar, tense_consistency, vocabulary, coherence. "score" is an integer 1-5, "example" is an exact quote from a learner line that supports the score, "explanation" links the example to the criterion. If the learner said too little to judge a criterion, use score null and an empty example.

Write every explanation in Russian. Keep quotes and corrections in English.`

var reviewSchema = json.RawMessage(`{
  "type": "object",
  "properties": {
    "highlight": {"type": "object", "properties": {"quote": {"type": "string"}, "explanation": {"type": "string"}}, "required": ["quote", "explanation"], "additionalProperties": false},
    "mistakes": {"type": "array", "items": {"type": "object", "properties": {"quote": {"type": "string"}, "correction": {"type": "string"}, "explanation": {"type": "string"}}, "required": ["quote", "correction", "explanation"], "additionalProperties": false}},
    "criteria": {"type": "array", "items": {"type": "object", "properties": {"id": {"type": "string", "enum": ["grammar", "tense_consistency", "vocabulary", "coherence"]}, "score": {"type": ["integer", "null"]}, "example": {"type": "string"}, "explanation": {"type": "string"}}, "required": ["id", "score", "example", "explanation"], "additionalProperties": false}}
  },
  "required": ["highlight", "mistakes", "criteria"],
  "additionalProperties": false
}`)

// reviewTranscript renders the conversation for the reviewer model with the
// learner's lines clearly marked.
func reviewTranscript(history []DialogueMessage, opener string) string {
	var b strings.Builder
	if opener != "" {
		fmt.Fprintf(&b, "PARTNER: %s\n", opener)
	}
	for _, message := range history {
		who := "LEARNER"
		if message.Role == "buddy" {
			who = "PARTNER"
		}
		fmt.Fprintf(&b, "%s: %s\n", who, message.Text)
	}
	return b.String()
}

func (g *Groq) Review(ctx context.Context, history []DialogueMessage, opener string) (Review, error) {
	var review Review
	if err := g.structuredChat(ctx, "conversation_review", reviewSchema, reviewPrompt, reviewTranscript(history, opener), &review); err != nil {
		return Review{}, err
	}
	return review, nil
}
