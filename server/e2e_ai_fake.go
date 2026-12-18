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
	retryReply    bool
	retryFirst    bool
	attempt       int
	replyCalls    int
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

func (ai *e2eFakeAI) turnHistory() string {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	data, _ := json.Marshal(ai.lastHistory)
	return string(data)
}

func e2eAI() TurnAI {
	return &e2eFakeAI{
		retryTest:  os.Getenv("BUDDY_E2E_RETRY_SECOND") == "1",
		retryReply: os.Getenv("BUDDY_E2E_REPLY_FAILURE") == "1",
		retryFirst: os.Getenv("BUDDY_E2E_REPLY_FAILURE_FIRST") == "1",
		empty:      os.Getenv("BUDDY_E2E_EMPTY_TRANSCRIPT") == "1",
	}
}
