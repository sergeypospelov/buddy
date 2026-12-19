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


func (ai *e2eFakeAI) SuggestTopic(_ context.Context, exclude []string) (string, error) {
	candidates := []string{
		"What did you do last weekend?",
		"Tell me about your favourite food.",
		"What are your plans for this evening?",
	}
	for _, c := range candidates {
		skip := false
		for _, e := range exclude {
			if e == c {
				skip = true
				break
			}
		}
		if !skip {
			return c, nil
		}
	}
	return "What makes you happy?", nil
}

func (ai *e2eFakeAI) Review(_ context.Context, history []DialogueMessage) (ReviewResult, error) {
	words := 0
	for _, m := range history {
		if m.Role == "user" {
			words += len(strings.Fields(m.Text))
		}
	}
	return ReviewResult{
		Criteria: []ReviewCriterion{
			{Name: "Grammar", Score: "4", Example: "I like to practice English", Explanation: "Простая грамматически корректная фраза."},
			{Name: "Tense consistency", Score: "Недостаточно данных", Explanation: "Мало реплик для оценки времён."},
			{Name: "Vocabulary", Score: "3", Example: "practice English", Explanation: "Базовая лексика."},
			{Name: "Coherence", Score: "4", Example: "", Explanation: "Реплики связаны с темой практики."},
		},
		Errors: []ReviewError{},
		WordCount: words,
	}, nil
}

func (ai *e2eFakeAI) turnHistory() string {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	data, _ := json.Marshal(ai.lastHistory)
	return string(data)
}

func e2eAI() TurnAI {
	return &e2eFakeAI{retryTest: os.Getenv("BUDDY_E2E_RETRY_SECOND") == "1", empty: os.Getenv("BUDDY_E2E_EMPTY_TRANSCRIPT") == "1"}
}
