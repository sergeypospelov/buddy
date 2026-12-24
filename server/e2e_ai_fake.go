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

func (ai *e2eFakeAI) Reply(_ context.Context, history []DialogueMessage, _ string, _ ReplyOptions) (string, error) {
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
	if len(history) == 2 &&
		history[0].Role == "user" && history[0].Text == "I like to practice English" &&
		history[1].Role == "buddy" && history[1].Text == "That sounds great!" {
		return "I remember your English practice.", nil
	}
	return "That sounds great!", nil
}
	ai.mu.Lock()
	defer ai.mu.Unlock()
	data, _ := json.Marshal(ai.lastHistory)
	return string(data)
}

func (ai *e2eFakeAI) Review(_ context.Context, messages []DialogueMessage) (ReviewResult, error) {
	score := func(v int) *int { return &v }(4)
	noScore := func(v int) *int { return &v }(3)
	return ReviewResult{
		GoodPhrases: []struct {
			Text        string `json:"text"`
			Explanation string `json:"explanation"`
		}{
			{Text: "I like to practice English", Explanation: "Clear and correct statement."},
		},
		Mistakes: []Mistake{
			{Quote: "I goes to store", Correction: "I go to the store", Explanation: "Subject-verb agreement."},
		},
		Scores: struct {
			Grammar     ScoreItem `json:"grammar"`
			Tenses      ScoreItem `json:"tenses"`
			Vocabulary  ScoreItem `json:"vocabulary"`
			Coherence   ScoreItem `json:"coherence"`
		}{
			Grammar:    ScoreItem{Score: score, Example: "I like to practice English", Explanation: "Correct subject-verb usage."},
			Tenses:     ScoreItem{Score: nil, Note: "Недостаточно данных"},
			Vocabulary: ScoreItem{Score: noScore, Example: "I like", Explanation: "Good basic vocabulary."},
			Coherence:  ScoreItem{Score: score, Example: "Dialogue flow", Explanation: "Good conversational flow."},
		},
	}, nil
}

func (ai *e2eFakeAI) StartExercise(_ context.Context, _ Mistake) (string, error) {
	return "Расскажите о вчерашнем дне, используя Past Simple.", nil
}

func (ai *e2eFakeAI) CheckAnswer(_ context.Context, _ Mistake, _ string) (string, bool, error) {
	return "Хорошо! Обратите внимание на правильное использование Past Simple.", true, nil
}

func e2eAI() TurnAI {
	return &e2eFakeAI{retryTest: os.Getenv("BUDDY_E2E_RETRY_SECOND") == "1", empty: os.Getenv("BUDDY_E2E_EMPTY_TRANSCRIPT") == "1"}
}
