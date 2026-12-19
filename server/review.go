package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"regexp"
	"strings"
)

const (
	maxReviewBody  = 512 << 10
	maxReviewTurns = 100
	maxReviewText  = 16 << 10
)

var errInvalidReview = errors.New("invalid review")

type ReviewTurn struct {
	ID   string `json:"message_id"`
	Role string `json:"role"`
	Text string `json:"text"`
}

type ReviewExample struct {
	SourceMessageID string `json:"source_message_id"`
	Quote           string `json:"quote"`
	Explanation     string `json:"explanation"`
}

type ReviewCorrection struct {
	ID              string `json:"id"`
	SourceMessageID string `json:"source_message_id"`
	Quote           string `json:"quote"`
	Correction      string `json:"correction"`
	Explanation     string `json:"explanation"`
	Category        string `json:"category"`
}

type AssessmentEvidence struct {
	SourceMessageID string `json:"source_message_id"`
	Quote           string `json:"quote"`
}

type CriterionAssessment struct {
	Score       *int                 `json:"score,omitempty"`
	Status      string               `json:"status,omitempty"`
	Evidence    []AssessmentEvidence `json:"evidence,omitempty"`
	Explanation string               `json:"explanation,omitempty"`
}

type ReviewAssessment struct {
	Grammar          CriterionAssessment `json:"grammar"`
	TenseConsistency CriterionAssessment `json:"tense_consistency"`
	Vocabulary       CriterionAssessment `json:"vocabulary"`
	Coherence        CriterionAssessment `json:"coherence"`
}

type ConversationReview struct {
	PositiveExample ReviewExample      `json:"positive_example"`
	Corrections     []ReviewCorrection `json:"corrections"`
	Assessment      ReviewAssessment   `json:"assessment"`
}

type ReviewGenerator interface {
	Review(context.Context, []ReviewTurn) (ConversationReview, error)
}

type reviewRequest struct {
	Turns []ReviewTurn `json:"turns"`
}

func newReviewHandler(generator ReviewGenerator) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || mediaType != "application/json" {
			writeReviewError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, maxReviewBody+1))
		if err != nil {
			writeReviewError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		if len(body) > maxReviewBody {
			writeReviewError(w, http.StatusRequestEntityTooLarge, "request_too_large")
			return
		}
		var input reviewRequest
		decoder := json.NewDecoder(strings.NewReader(string(body)))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF || !validReviewTurns(input.Turns) {
			writeReviewError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		if generator == nil {
			writeReviewError(w, http.StatusBadGateway, "upstream_error")
			return
		}
		result, err := generator.Review(r.Context(), input.Turns)
		if err != nil {
			writeReviewError(w, http.StatusBadGateway, "upstream_error")
			return
		}
		result, err = validateReview(result, input.Turns)
		if err != nil {
			writeReviewError(w, http.StatusBadGateway, "review_unusable")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if err := json.NewEncoder(w).Encode(result); err != nil {
			return
		}
	})
}

func validReviewTurns(turns []ReviewTurn) bool {
	if len(turns) == 0 || len(turns) > maxReviewTurns {
		return false
	}
	ids := make(map[string]struct{}, len(turns))
	userTurn := false
	for index, turn := range turns {
		if turn.ID == "" || len(turn.ID) > 128 || strings.TrimSpace(turn.Text) == "" || len(turn.Text) > maxReviewText || turn.Role != "user" && turn.Role != "buddy" {
			return false
		}
		if turn.Role != []string{"user", "buddy"}[index%2] {
			return false
		}
		if _, exists := ids[turn.ID]; exists {
			return false
		}
		ids[turn.ID] = struct{}{}
		if turn.Role == "user" {
			userTurn = true
		}
	}
	return userTurn
}

func validateReview(result ConversationReview, turns []ReviewTurn) (ConversationReview, error) {
	userText := make(map[string]string, len(turns))
	for _, turn := range turns {
		if turn.Role == "user" {
			userText[turn.ID] = turn.Text
		}
	}
	positive := result.PositiveExample
	if positive.SourceMessageID == "" || strings.TrimSpace(positive.Quote) == "" || strings.TrimSpace(positive.Explanation) == "" || !strings.Contains(userText[positive.SourceMessageID], positive.Quote) {
		return ConversationReview{}, errInvalidReview
	}
	valid := make([]ReviewCorrection, 0, len(result.Corrections))
	seen := make(map[string]struct{}, len(result.Corrections))
	for _, correction := range result.Corrections {
		if !validCorrection(correction, userText) {
			continue
		}
		correction.ID = reviewFindingID(correction.SourceMessageID, correction.Category, correction.Quote)
		if _, exists := seen[correction.ID]; exists {
			continue
		}
		seen[correction.ID] = struct{}{}
		valid = append(valid, correction)
	}
	result.PositiveExample.Quote = positive.Quote
	result.PositiveExample.Explanation = strings.TrimSpace(positive.Explanation)
	result.Corrections = valid
	result.Assessment = validateAssessment(result.Assessment, turns)
	return result, nil
}

func validateAssessment(assessment ReviewAssessment, turns []ReviewTurn) ReviewAssessment {
	userText := make(map[string]string, len(turns))
	for _, turn := range turns {
		if turn.Role == "user" {
			userText[turn.ID] = turn.Text
		}
	}
	assessment.Grammar = validateCriterion(assessment.Grammar, userText, false, false)
	assessment.TenseConsistency = validateCriterion(assessment.TenseConsistency, userText, true, false)
	assessment.Vocabulary = validateCriterion(assessment.Vocabulary, userText, false, false)
	assessment.Coherence = validateCriterion(assessment.Coherence, userText, false, true)
	return assessment
}

func validateCriterion(criterion CriterionAssessment, userText map[string]string, requireTimeReferences, requireNarrative bool) CriterionAssessment {
	if criterion.Status == "insufficient_data" {
		return insufficientAssessment()
	}
	if criterion.Score == nil || *criterion.Score < 1 || *criterion.Score > 5 || strings.TrimSpace(criterion.Explanation) == "" || len(criterion.Evidence) < 2 {
		return insufficientAssessment()
	}
	seen := make(map[string]struct{}, len(criterion.Evidence))
	turnIDs := make(map[string]struct{}, len(criterion.Evidence))
	for index := range criterion.Evidence {
		evidence := &criterion.Evidence[index]
		text, exists := userText[evidence.SourceMessageID]
		if !exists || strings.TrimSpace(evidence.Quote) == "" || !strings.Contains(text, evidence.Quote) {
			return insufficientAssessment()
		}
		key := evidence.SourceMessageID + "\x00" + evidence.Quote
		if _, duplicate := seen[key]; duplicate {
			return insufficientAssessment()
		}
		seen[key] = struct{}{}
		turnIDs[evidence.SourceMessageID] = struct{}{}
		if requireTimeReferences && !hasTimeReference(evidence.Quote) {
			return insufficientAssessment()
		}
	}
	if requireNarrative && len(turnIDs) < 2 {
		if len(turnIDs) != 1 || !sustainedNarrative(criterion.Evidence) {
			return insufficientAssessment()
		}
	}
	criterion.Status = ""
	criterion.Explanation = strings.TrimSpace(criterion.Explanation)
	return criterion
}

func insufficientAssessment() CriterionAssessment {
	return CriterionAssessment{Status: "insufficient_data"}
}

var timeReferencePattern = regexp.MustCompile(`(?i)\b(?:yesterday|today|tomorrow|now|last\s+(?:week|month|year|night|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)|next\s+(?:week|month|year|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)|\d+\s+(?:days?|weeks?|months?|years?)\s+ago|every\s+(?:day|week|month|year)|in\s+20\d{2})\b`)

func hasTimeReference(text string) bool {
	return timeReferencePattern.MatchString(text)
}

func sustainedNarrative(evidence []AssessmentEvidence) bool {
	if len(evidence) < 2 {
		return false
	}
	for _, item := range evidence {
		if len(strings.Fields(item.Quote)) < 3 {
			return false
		}
	}
	return true
}

func validCorrection(correction ReviewCorrection, userText map[string]string) bool {
	if strings.TrimSpace(correction.Quote) == "" || strings.TrimSpace(correction.Correction) == "" || strings.TrimSpace(correction.Explanation) == "" {
		return false
	}
	if !strings.Contains(userText[correction.SourceMessageID], correction.Quote) {
		return false
	}
	switch correction.Category {
	case "grammar", "tense_consistency", "vocabulary", "coherence", "other":
		return true
	default:
		return false
	}
}

func reviewFindingID(messageID, category, quote string) string {
	sum := sha256.Sum256([]byte(messageID + "\x00" + category + "\x00" + quote))
	return hex.EncodeToString(sum[:16])
}

func writeReviewError(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(struct {
		Code string `json:"code"`
	}{Code: code})
}
