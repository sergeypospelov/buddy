package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"regexp"
	"strings"
)

const maxPracticeBody = 32 << 10

var (
	practiceFindingIDPattern  = regexp.MustCompile(`^[a-f0-9]{32}$`)
	practiceExerciseIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{20,64}$`)
	practicePastVerbPattern   = regexp.MustCompile(`(?i)\b(?:went|walked|visited|played|cooked|saw|had|was|were|made|did)\b`)
)

type PracticeFinding struct {
	ID              string `json:"finding_id"`
	SourceMessageID string `json:"source_message_id"`
	Category        string `json:"category"`
	Quote           string `json:"quote"`
	Correction      string `json:"correction"`
	Explanation     string `json:"explanation"`
}

type PracticeExerciseRequest struct {
	Finding        PracticeFinding `json:"finding"`
	TargetSkill    string          `json:"target_skill,omitempty"`
	ExerciseID     string          `json:"exercise_id,omitempty"`
	Attempt        int             `json:"attempt,omitempty"`
	PreviousPrompt string          `json:"previous_prompt,omitempty"`
}

type PracticeExercise struct {
	ExerciseID  string `json:"exercise_id"`
	TargetSkill string `json:"target_skill"`
	Prompt      string `json:"prompt"`
	Attempt     int    `json:"attempt"`
}

type PracticeFeedback struct {
	TargetSkill   string `json:"target_skill"`
	Status        string `json:"status"`
	EvidenceQuote string `json:"evidence_quote"`
	Explanation   string `json:"explanation"`
}

type PracticeAttemptRequest struct {
	ExerciseID  string          `json:"exercise_id"`
	Finding     PracticeFinding `json:"finding"`
	TargetSkill string          `json:"target_skill"`
	Prompt      string          `json:"prompt"`
	Attempt     int             `json:"attempt"`
	Answer      string          `json:"answer"`
}

type PracticeAttemptResponse struct {
	ExerciseID string           `json:"exercise_id"`
	Attempt    int              `json:"attempt"`
	Feedback   PracticeFeedback `json:"feedback"`
	CanRetry   bool             `json:"can_retry"`
}

type PracticeGenerator interface {
	GeneratePractice(context.Context, PracticeFinding, string, int, string) (string, error)
	EvaluatePractice(context.Context, PracticeFinding, string, string, string, int) (PracticeFeedback, error)
}

func newPracticeExerciseHandler(generator PracticeGenerator) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input PracticeExerciseRequest
		if !decodePracticeRequest(w, r, &input) || !validPracticeFinding(input.Finding) {
			writeReviewError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		target, ok := practiceTarget(input.Finding)
		if !ok || input.TargetSkill != "" && input.TargetSkill != target || input.Attempt < 0 || input.Attempt > 10 || len(input.PreviousPrompt) > 1024 {
			writeReviewError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		attempt := input.Attempt
		if input.ExerciseID == "" {
			if attempt > 1 || input.PreviousPrompt != "" {
				writeReviewError(w, http.StatusBadRequest, "invalid_request")
				return
			}
			attempt = 1
			id, err := newPracticeExerciseID()
			if err != nil {
				writeReviewError(w, http.StatusInternalServerError, "upstream_error")
				return
			}
			input.ExerciseID = id
		} else if !practiceExerciseIDPattern.MatchString(input.ExerciseID) || attempt < 2 || input.TargetSkill != target || strings.TrimSpace(input.PreviousPrompt) == "" {
			writeReviewError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		if generator == nil {
			writeReviewError(w, http.StatusBadGateway, "upstream_error")
			return
		}
		prompt, err := generator.GeneratePractice(r.Context(), input.Finding, target, attempt, input.PreviousPrompt)
		if err != nil || len(strings.TrimSpace(prompt)) == 0 || len(prompt) > 1024 {
			writeReviewError(w, http.StatusBadGateway, "upstream_error")
			return
		}
		writePracticeJSON(w, PracticeExercise{ExerciseID: input.ExerciseID, TargetSkill: target, Prompt: strings.TrimSpace(prompt), Attempt: attempt})
	})
}

func newPracticeAttemptHandler(generator PracticeGenerator) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(strings.Trim(strings.TrimPrefix(r.URL.Path, "/v1/practice/exercises/"), "/"), "/")
		if len(parts) != 2 || parts[0] == "" || parts[1] != "attempts" || !practiceExerciseIDPattern.MatchString(parts[0]) {
			writeReviewError(w, http.StatusNotFound, "not_found")
			return
		}
		var input PracticeAttemptRequest
		if !decodePracticeRequest(w, r, &input) || !validPracticeFinding(input.Finding) || input.ExerciseID != parts[0] || input.Attempt < 1 || input.Attempt > 10 || len(input.Prompt) == 0 || len(input.Prompt) > 1024 || len(input.Answer) == 0 || len(input.Answer) > 4096 {
			writeReviewError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		target, ok := practiceTarget(input.Finding)
		if !ok || input.TargetSkill != target {
			writeReviewError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		if generator == nil {
			writeReviewError(w, http.StatusBadGateway, "upstream_error")
			return
		}
		feedback, err := generator.EvaluatePractice(r.Context(), input.Finding, target, input.Prompt, input.Answer, input.Attempt)
		if err != nil || !validPracticeFeedback(feedback, target, input.Answer) {
			writeReviewError(w, http.StatusBadGateway, "upstream_error")
			return
		}
		writePracticeJSON(w, PracticeAttemptResponse{ExerciseID: input.ExerciseID, Attempt: input.Attempt, Feedback: feedback, CanRetry: input.Attempt < 10})
	})
}

func decodePracticeRequest(w http.ResponseWriter, r *http.Request, target any) bool {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		return false
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxPracticeBody+1))
	if err != nil || len(body) > maxPracticeBody {
		return false
	}
	decoder := json.NewDecoder(strings.NewReader(string(body)))
	decoder.DisallowUnknownFields()
	return decoder.Decode(target) == nil && decoder.Decode(new(any)) == io.EOF
}

func validPracticeFinding(finding PracticeFinding) bool {
	return practiceFindingIDPattern.MatchString(finding.ID) && strings.TrimSpace(finding.SourceMessageID) != "" && len(finding.SourceMessageID) <= 128 && len(strings.TrimSpace(finding.Quote)) > 0 && len(finding.Quote) <= 2048 && len(strings.TrimSpace(finding.Correction)) > 0 && len(finding.Correction) <= 2048 && len(finding.Explanation) <= 2048 && finding.Category != "" && len(finding.Category) <= 64
}

func practiceTarget(finding PracticeFinding) (string, bool) {
	switch finding.Category {
	case "tense_consistency":
		return "past_tense", true
	case "grammar":
		return "grammar_form", true
	case "vocabulary":
		return "word_choice", true
	case "coherence":
		return "connected_speech", true
	default:
		return "", false
	}
}

func validPracticeFeedback(feedback PracticeFeedback, target, answer string) bool {
	if feedback.TargetSkill != target || feedback.Status != "applied" && feedback.Status != "needs_practice" || strings.TrimSpace(feedback.Explanation) == "" || len(feedback.Explanation) > 2048 || strings.TrimSpace(feedback.EvidenceQuote) == "" {
		return false
	}
	return strings.Contains(answer, feedback.EvidenceQuote)
}

func newPracticeExerciseID() (string, error) {
	bytes := make([]byte, 18)
	if _, err := rand.Read(bytes); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(bytes), nil
}

func writePracticeJSON(w http.ResponseWriter, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(value)
}
