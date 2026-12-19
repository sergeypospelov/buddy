//go:build e2e

package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"sync"
)

type e2eFakeAI struct {
	lastHistory   []DialogueMessage
	mu            sync.Mutex
	retryTest     bool
	attempt       int
	failedAudio   [sha256.Size]byte
	failedHistory []DialogueMessage
	empty         bool
	partnerTest   bool
}

func (ai *e2eFakeAI) Transcribe(_ context.Context, audio []byte) (transcription, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	if ai.retryTest {
		ai.attempt++
		if len(audio) == 0 {
			return transcription{}, errors.New("missing recording")
		}
		switch ai.attempt {
		case 2:
			ai.failedAudio = sha256.Sum256(audio)
		case 3:
			if sha256.Sum256(audio) != ai.failedAudio {
				return transcription{}, errors.New("recording changed on retry")
			}
		}
	}
	if ai.empty {
		return transcription{}, nil
	}
	if ai.partnerTest {
		return transcription{Text: "Let's practise ordering coffee"}, nil
	}
	return transcription{Text: "I like to practice English"}, nil
}

func (ai *e2eFakeAI) Reply(_ context.Context, history []DialogueMessage, _ string, options turnOptions) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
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
	if ai.partnerTest {
		if options.partner == alexPartner {
			return "Hi! What can I get you?", nil
		}
		return "Try saying: Could I have a latte, please?", nil
	}
	if options.difficulty == advancedSpeech {
		return "That sounds like a rewarding pursuit.", nil
	}
	if len(history) == 2 &&
		history[0].Role == "user" && history[0].Text == "I like to practice English" &&
		history[1].Role == "buddy" && history[1].Text == "That sounds great!" {
		return "I remember your English practice.", nil
	}
	return "That sounds great!", nil
}

func (ai *e2eFakeAI) turnHistory() string {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	data, _ := json.Marshal(ai.lastHistory)
	return string(data)
}

func e2eAI() TurnAI {
	return &e2eFakeAI{
		retryTest:   os.Getenv("BUDDY_E2E_RETRY_SECOND") == "1",
		empty:       os.Getenv("BUDDY_E2E_EMPTY_TRANSCRIPT") == "1",
		partnerTest: os.Getenv("BUDDY_E2E_PARTNER_TEST") == "1",
	}
}

func (ai *e2eFakeAI) Review(_ context.Context, transcripts []string) (conversationReview, error) {
	review := conversationReview{
		Strength:    &reviewStrength{Quote: transcripts[0], Explanation: "Мысль выражена понятно."},
		Corrections: []reviewCorrection{},
	}
	for _, transcript := range transcripts {
		if transcript == "Yesterday I go to the park" {
			review.Strength = &reviewStrength{Quote: "to the park", Explanation: "Место названо ясно."}
			review.Criteria = reviewCriteria{
				"grammar": {Score: 3, Quote: "I go", Explanation: "Порядок слов верный, но для вчерашнего события нужна форма went."},
			}
			review.Corrections = append(review.Corrections, reviewCorrection{
				Quote: transcript, Correction: "Yesterday I went to the park",
				Explanation: "Yesterday указывает на прошлое, поэтому нужно went.",
			})
		}
		if transcript == "She have a bicycle" {
			review.Corrections = append(review.Corrections, reviewCorrection{
				Quote: transcript, Correction: "She has a bicycle",
				Explanation: "С she нужна форма has.",
			})
		}
		if transcript == "I go to work every day, but yesterday I go to the park." {
			review.Corrections = append(review.Corrections, reviewCorrection{
				Quote: transcript, Correction: "I go to work every day, but yesterday I went to the park.",
				Explanation: "Вчерашнее событие требует прошедшего времени.",
				Anchor:      &reviewAnchor{Turn: 1, Target: "go", Occurrence: 2},
			})
		}
	}
	return review, nil
}

func (ai *e2eFakeAI) ExplainReview(_ context.Context, request reviewFollowUp) (string, error) {
	if request.Question == "Почему за грамматику 3 из 5?" {
		if grammar := request.Review.Criteria["grammar"]; grammar != nil && grammar.Score == 3 && grammar.Quote == "I go" {
			return "За грамматику 3 из 5, потому что в цитате I go порядок слов верный, а форма глагола не подходит для прошлого.", nil
		}
		return "", errors.New("missing grammar assessment")
	}
	return "Went — форма прошедшего времени глагола go.", nil
}

func (ai *e2eFakeAI) CreatePractice(_ context.Context, item practiceCorrection) (string, error) {
	if item.Correction == "She has a bicycle" {
		return "Describe something a friend has.", nil
	}
	return "Tell me what you did yesterday.", nil
}

func (ai *e2eFakeAI) CheckPractice(_ context.Context, attempt practiceAttempt) (string, error) {
	if attempt.Answer == "I go to the park yesterday." {
		return "Для вчерашнего события нужна форма went: I went to the park yesterday.", nil
	}
	return "Ты правильно использовал прошедшее время.", nil
}
