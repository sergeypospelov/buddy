//go:build e2e

package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"strings"
	"sync"
)

type e2eFakeAI struct {
	lastHistory       []DialogueMessage
	mu                sync.Mutex
	retryTest         bool
	retryReply        bool
	retryFirst        bool
	attempt           int
	replyCalls        int
	reviewCalls       int
	reviewFails       int
	practiceCalls     int
	practiceEvalCalls int
	failedAudio       [sha256.Size]byte
	failedHistory     []DialogueMessage
	empty             bool
}

func (ai *e2eFakeAI) GeneratePractice(_ context.Context, finding PracticeFinding, target string, attempt int, _ string) (string, error) {
	ai.mu.Lock()
	ai.practiceCalls++
	ai.mu.Unlock()
	if finding.Category == "tense_consistency" && target == "past_tense" {
		if attempt > 1 {
			return "What did you do last weekend?", nil
		}
		return "Tell me about what you did yesterday.", nil
	}
	return "Describe one example that practices the selected skill.", nil
}

func (ai *e2eFakeAI) EvaluatePractice(_ context.Context, _ PracticeFinding, target, _ string, answer string, _ int) (PracticeFeedback, error) {
	ai.mu.Lock()
	ai.practiceCalls++
	ai.practiceEvalCalls++
	evalCall := ai.practiceEvalCalls
	ai.mu.Unlock()
	if strings.TrimSpace(answer) == "" {
		return PracticeFeedback{}, errors.New("empty answer")
	}
	status, explanation := "needs_practice", "Try using a past-tense verb for the completed event."
	if target != "past_tense" || practicePastVerbPattern.MatchString(answer) {
		status, explanation = "applied", "You used a past-tense form for the event."
	}
	if os.Getenv("BUDDY_E2E_PRACTICE_BAD_EVIDENCE_FIRST") == "1" && evalCall == 1 {
		return PracticeFeedback{TargetSkill: target, Status: status, EvidenceQuote: "unsupported provider quote", Explanation: explanation}, nil
	}
	return PracticeFeedback{TargetSkill: target, Status: status, EvidenceQuote: strings.TrimSpace(answer), Explanation: explanation}, nil
}

func (ai *e2eFakeAI) Transcribe(_ context.Context, audio []byte) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	if ai.retryTest {
		ai.attempt++
		if len(audio) == 0 {
			return "", errors.New("missing recording")
		}
		switch ai.attempt {
		case 2:
			ai.failedAudio = sha256.Sum256(audio)
		case 3:
			if sha256.Sum256(audio) != ai.failedAudio {
				return "", errors.New("recording changed on retry")
			}
		}
	}
	if ai.empty {
		return "", nil
	}
	return "I like to practice English", nil
}

func (ai *e2eFakeAI) TranscribeWords(_ context.Context, _ []byte) (WordTranscript, error) {
	avgLogProb, noSpeech := -0.1, 0.01
	if os.Getenv("BUDDY_E2E_WORDS_UNCERTAIN") == "1" {
		avgLogProb = -1.2
	}
	text := os.Getenv("BUDDY_E2E_WORDS_TEXT")
	if text == "" {
		text = "I go yesterday"
	}
	tokens := tokenize(text)
	result := WordTranscript{Text: text, Duration: 2, Words: make([]TimedWord, 0, len(tokens))}
	for index, token := range tokens {
		word := TimedWord{Text: token.text, Start: float64(index) * 0.45, End: float64(index)*0.45 + 0.25}
		if os.Getenv("BUDDY_E2E_WORDS_MISSING_BOUNDARIES") != "1" {
			word.AvgLogProb, word.NoSpeech = &avgLogProb, &noSpeech
		}
		result.Words = append(result.Words, word)
	}
	return result, nil
}

func (ai *e2eFakeAI) Reply(_ context.Context, history []DialogueMessage, transcript, level, partnerID string) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	ai.replyCalls++
	if ai.retryFirst && ai.replyCalls == 1 {
		return "", context.DeadlineExceeded
	}
	if ai.retryReply && ai.replyCalls == 2 {
		return "", context.DeadlineExceeded
	}
	if ai.retryTest {
		switch ai.attempt {
		case 2:
			ai.failedHistory = slices.Clone(history)
			return "", context.DeadlineExceeded
		case 3:
			if !slices.Equal(ai.failedHistory, history) {
				return "", errors.New("history changed on retry")
			}
		}
	}
	ai.lastHistory = append([]DialogueMessage(nil), history...)
	if transcript == "Let's practise ordering coffee" {
		if partnerID == "barista" {
			return "Of course! What would you like to order?", nil
		}
		if partnerID == "teacher" {
			return "We can practise saying, ‘I'd like a coffee, please.’ What would you like to order?", nil
		}
	}
	if level == "advanced" {
		return "That's a fascinating way to develop your English fluency.", nil
	}
	if len(history) == 2 &&
		history[0].Role == "user" && history[0].Text == "I like to practice English" &&
		history[1].Role == "buddy" && history[1].Text == "That sounds great!" {
		return "I remember your English practice.", nil
	}
	return "That sounds great!", nil
}

func (ai *e2eFakeAI) Review(_ context.Context, turns []ReviewTurn) (ConversationReview, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	ai.reviewCalls++
	if ai.reviewCalls <= ai.reviewFails {
		return ConversationReview{}, context.DeadlineExceeded
	}
	for _, turn := range turns {
		if turn.Role == "user" && turn.Text == "I enjoy hiking every weekend. Last month I walked a long trail with friends. We packed sandwiches and water because the path was steep. It was tiring, but I want to do it again tomorrow." {
			return ConversationReview{
				PositiveExample: ReviewExample{SourceMessageID: turn.ID, Quote: "I enjoy hiking every weekend", Explanation: "The phrase clearly shares a personal interest."},
				Corrections:     []ReviewCorrection{},
				Assessment: ReviewAssessment{
					Grammar:          e2eScoredCriterion(4, turn.ID, "I enjoy hiking every weekend", "We packed sandwiches and water"),
					TenseConsistency: e2eScoredCriterion(4, turn.ID, "Last month I walked a long trail with friends", "I want to do it again tomorrow"),
					Vocabulary:       e2eScoredCriterion(4, turn.ID, "a long trail", "steep"),
					Coherence:        e2eScoredCriterion(4, turn.ID, "I enjoy hiking every weekend. Last month I walked a long trail with friends.", "We packed sandwiches and water because the path was steep. It was tiring, but I want to do it again tomorrow."),
				},
			}, nil
		}
		if turn.Role == "user" && turn.Text == "I enjoy hiking and swimming." {
			return ConversationReview{
				PositiveExample: ReviewExample{SourceMessageID: turn.ID, Quote: turn.Text, Explanation: "The phrase clearly shares a personal interest."},
				Corrections:     []ReviewCorrection{},
				Assessment: ReviewAssessment{
					Grammar:          insufficientAssessment(),
					TenseConsistency: insufficientAssessment(),
					Vocabulary:       e2eScoredCriterion(4, turn.ID, "hiking", "swimming"),
					Coherence:        insufficientAssessment(),
				},
			}, nil
		}
		if turn.Role == "user" && turn.Text == "I like, like hiking" {
			return ConversationReview{
				PositiveExample: ReviewExample{SourceMessageID: turn.ID, Quote: "I like", Explanation: "The phrase communicates a clear preference."},
				Corrections:     []ReviewCorrection{{SourceMessageID: turn.ID, Quote: "I like, like hiking", Correction: "I like hiking", Explanation: "Remove the repeated word.", Category: "grammar"}},
			}, nil
		}
		if turn.Role == "user" && turn.Text == "I go yesterday" {
			return ConversationReview{
				PositiveExample: ReviewExample{SourceMessageID: turn.ID, Quote: turn.Text, Explanation: "The meaning is easy to understand."},
				Corrections: []ReviewCorrection{
					{SourceMessageID: turn.ID, Quote: "I go yesterday", Correction: "I went yesterday", Explanation: "Use the past form with yesterday.", Category: "tense_consistency"},
					{SourceMessageID: turn.ID, Quote: "I live near the sea", Correction: "I live inland", Explanation: "Unsupported fixture quote.", Category: "grammar"},
				},
			}, nil
		}
	}
	for _, turn := range turns {
		if turn.Role == "user" {
			return ConversationReview{
				PositiveExample: ReviewExample{SourceMessageID: turn.ID, Quote: turn.Text, Explanation: "The meaning is easy to understand."},
				Corrections:     []ReviewCorrection{},
			}, nil
		}
	}
	return ConversationReview{}, errInvalidReview
}

func (ai *e2eFakeAI) turnHistory() string {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	data, _ := json.Marshal(ai.lastHistory)
	return string(data)
}

func e2eScoredCriterion(score int, messageID string, quotes ...string) CriterionAssessment {
	evidence := make([]AssessmentEvidence, 0, len(quotes))
	for _, quote := range quotes {
		evidence = append(evidence, AssessmentEvidence{SourceMessageID: messageID, Quote: quote})
	}
	return CriterionAssessment{Score: &score, Evidence: evidence, Explanation: "The examples support this criterion."}
}

func e2eAI() TurnAI {
	if os.Getenv("BUDDY_E2E_NO_AI") == "1" {
		return nil
	}
	return &e2eFakeAI{
		retryTest:  os.Getenv("BUDDY_E2E_RETRY_SECOND") == "1",
		retryReply: os.Getenv("BUDDY_E2E_REPLY_FAILURE") == "1",
		retryFirst: os.Getenv("BUDDY_E2E_REPLY_FAILURE_FIRST") == "1",
		reviewFails: func() int {
			if os.Getenv("BUDDY_E2E_REVIEW_FAILURE_FIRST") == "1" {
				return 1
			}
			return 0
		}(),
		empty: os.Getenv("BUDDY_E2E_EMPTY_TRANSCRIPT") == "1",
	}
}
