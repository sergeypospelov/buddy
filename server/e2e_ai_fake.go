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
	lastHistory    []DialogueMessage
	mu             sync.Mutex
	retryTest      bool
	attempt        int
	failedAudio    [sha256.Size]byte
	failedHistory  []DialogueMessage
	empty          bool
	lastComplexity string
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

func (ai *e2eFakeAI) Reply(ctx context.Context, history []DialogueMessage, transcript string) (string, error) {
	return ai.ReplyWithComplexity(ctx, history, transcript, "simple")
}

func (ai *e2eFakeAI) ReplyWithComplexity(_ context.Context, history []DialogueMessage, _ string, complexity string) (string, error) {
	return ai.replyWithPersona(history, complexity, "buddy")
}

func (ai *e2eFakeAI) ReplyWithPersona(_ context.Context, history []DialogueMessage, _ string, complexity string, persona string) (string, error) {
	return ai.replyWithPersona(history, complexity, persona)
}

func (ai *e2eFakeAI) replyWithPersona(history []DialogueMessage, complexity string, persona string) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	ai.lastComplexity = complexity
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
	if persona == "barista" {
		return "Certainly! What size coffee would you like?", nil
	}
	if persona == "teacher" {
		return "Let’s practise it: ‘I would like to order a coffee, please.’", nil
	}
	if complexity == "advanced" {
		return "This is an engaging subject; could you elaborate with a few more specifics?", nil
	}
	if len(history) == 2 &&
		history[0].Role == "user" && history[0].Text == "I like to practice English" &&
		history[1].Role == "buddy" && history[1].Text == "That sounds great!" {
		return "I remember your English practice.", nil
	}
	if complexity == "advanced" {
		return "That sounds remarkably engaging!", nil
	}
	return "That sounds great!", nil
}

func (ai *e2eFakeAI) turnHistory() string {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	data, _ := json.Marshal(ai.lastHistory)
	return string(data)
}

func (ai *e2eFakeAI) turnComplexity() string {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	return ai.lastComplexity
}

func e2eAI() TurnAI {
	return &e2eFakeAI{retryTest: os.Getenv("BUDDY_E2E_RETRY_SECOND") == "1", empty: os.Getenv("BUDDY_E2E_EMPTY_TRANSCRIPT") == "1"}
}
