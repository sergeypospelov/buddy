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

// Review is the post-conversation feedback on the learner's English. The
// server keeps only quotes that actually occur in the learner's lines, so the
// UI never presents an invented example as a real mistake.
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
// there is not enough evidence. A nil score never carries an example.
type ReviewCriterion struct {
	ID          string `json:"id"`
	Score       *int   `json:"score"`
	Example     string `json:"example"`
	Explanation string `json:"explanation"`
}

// reviewCriteria is the fixed order shown to the user.
var reviewCriteria = []string{"grammar", "tense_consistency", "vocabulary", "coherence"}

// minWordsForScores is the amount of learner speech below which no criterion is
// scored: one short phrase says nothing reliable about range or coherence.
const minWordsForScores = 15

// TurnReviewer is implemented by AI backends that can review a conversation.
type TurnReviewer interface {
	Review(context.Context, []DialogueMessage, string, ReplyOptions) (Review, error)
}

type reviewRequest struct {
	History []DialogueMessage `json:"history"`
	Opener  string            `json:"opener"`
	Partner string            `json:"partner"`
}

const maxReviewBody = 256 << 10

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
		opts, _ := normalizeOptions(ReplyOptions{Partner: req.Partner, Opener: req.Opener})
		raw, err := reviewer.Review(r.Context(), req.History, strings.TrimSpace(req.Opener), opts)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		json.NewEncoder(w).Encode(normalizeReview(raw, req.History))
	})
}

func parseReview(r *http.Request) (reviewRequest, error) {
	var req reviewRequest
	bad := turnError{"invalid_request", http.StatusBadRequest}
	if strings.TrimSpace(strings.Split(r.Header.Get("Content-Type"), ";")[0]) != "application/json" {
		return req, bad
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxReviewBody+1))
	if err != nil || len(body) > maxReviewBody {
		return req, turnError{"request_too_large", http.StatusRequestEntityTooLarge}
	}
	if json.Unmarshal(body, &req) != nil || !validHistory(req.History) || len(req.Opener) > maxOpenerText || len(req.Partner) > 64 {
		return req, bad
	}
	if _, ok := normalizeOptions(ReplyOptions{Partner: req.Partner, Opener: req.Opener}); !ok {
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

func countUserWords(history []DialogueMessage) int {
	words := 0
	for _, text := range userTexts(history) {
		words += len(strings.Fields(text))
	}
	return words
}

// findUserQuote returns the exact substring from the learner's own lines. The
// search is case-insensitive so a model may change capitalisation, but the
// returned quote always uses the learner's actual characters.
func findUserQuote(texts []string, quote string) (string, bool) {
	quote = strings.TrimSpace(quote)
	if quote == "" {
		return "", false
	}
	lowerQuote := strings.ToLower(quote)
	for _, text := range texts {
		if index := strings.Index(strings.ToLower(text), lowerQuote); index >= 0 {
			return text[index : index+len(quote)], true
		}
	}
	return "", false
}

func normalizeKey(text string) string {
	text = strings.ToLower(strings.Join(strings.Fields(text), " "))
	return strings.TrimFunc(text, func(r rune) bool { return unicode.IsPunct(r) || unicode.IsSpace(r) })
}

// normalizeReview drops anything the learner did not actually say and always
// returns the four criteria in a stable order.
func normalizeReview(raw Review, history []DialogueMessage) Review {
	texts := userTexts(history)
	out := Review{Mistakes: []ReviewMistake{}, Criteria: []ReviewCriterion{}}

	if raw.Highlight != nil {
		if quote, ok := findUserQuote(texts, raw.Highlight.Quote); ok && strings.TrimSpace(raw.Highlight.Explanation) != "" {
			out.Highlight = &ReviewHighlight{Quote: quote, Explanation: strings.TrimSpace(raw.Highlight.Explanation)}
		}
	}

	seenMistakes := make(map[string]bool)
	for _, mistake := range raw.Mistakes {
		quote, quoteOK := findUserQuote(texts, mistake.Quote)
		correction := strings.TrimSpace(mistake.Correction)
		explanation := strings.TrimSpace(mistake.Explanation)
		if !quoteOK || correction == "" || explanation == "" || normalizeKey(correction) == normalizeKey(quote) {
			continue
		}
		key := normalizeKey(quote) + "\x00" + normalizeKey(correction)
		if seenMistakes[key] {
			continue
		}
		seenMistakes[key] = true
		out.Mistakes = append(out.Mistakes, ReviewMistake{
			Quote:       quote,
			Correction:  correction,
			Explanation: explanation,
		})
	}

	words := countUserWords(history)
	byID := make(map[string]ReviewCriterion, len(raw.Criteria))
	for _, criterion := range raw.Criteria {
		if _, seen := byID[criterion.ID]; !seen {
			byID[criterion.ID] = criterion
		}
	}
	for _, id := range reviewCriteria {
		criterion, found := byID[id]
		scored := found &&
			words >= minWordsForScores &&
			criterion.Score != nil &&
			*criterion.Score >= 1 && *criterion.Score <= 5 &&
			strings.TrimSpace(criterion.Explanation) != ""
		example := ""
		if scored {
			var ok bool
			example, ok = findUserQuote(texts, criterion.Example)
			scored = ok
		}
		if !scored {
			out.Criteria = append(out.Criteria, ReviewCriterion{ID: id})
			continue
		}
		score := *criterion.Score
		out.Criteria = append(out.Criteria, ReviewCriterion{
			ID:          id,
			Score:       &score,
			Example:     example,
			Explanation: strings.TrimSpace(criterion.Explanation),
		})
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

func (g *Groq) Review(ctx context.Context, history []DialogueMessage, opener string, _ ReplyOptions) (Review, error) {
	var review Review
	if err := g.structuredChat(ctx, "conversation_review", reviewSchema, reviewPrompt, reviewTranscript(history, opener), &review); err != nil {
		return Review{}, err
	}
	return review, nil
}
