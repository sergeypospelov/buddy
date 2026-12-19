//go:build e2e

package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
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

	transcripts      []string
	nextTranscript   int
	genericReplies   []string
	nextGenericReply int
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
	if transcript, ok := nextE2EItem(ai.transcripts, &ai.nextTranscript); ok {
		return transcript, nil
	}
	if transcript := strings.TrimSpace(os.Getenv("BUDDY_E2E_TRANSCRIPT")); transcript != "" {
		return transcript, nil
	}
	return "I like to practice English", nil
}

func (ai *e2eFakeAI) Reply(ctx context.Context, history []DialogueMessage, transcript string) (string, error) {
	return ai.ReplyWithOptions(ctx, history, transcript, replyOptions{Difficulty: difficultySimple, Character: characterTeacher})
}

func (ai *e2eFakeAI) ReplyWithDifficulty(ctx context.Context, history []DialogueMessage, transcript, difficulty string) (string, error) {
	return ai.ReplyWithOptions(ctx, history, transcript, replyOptions{Difficulty: difficulty, Character: characterTeacher})
}

func (ai *e2eFakeAI) ReplyWithOptions(_ context.Context, history []DialogueMessage, transcript string, options replyOptions) (string, error) {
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
	lowerTranscript := strings.ToLower(transcript)
	if options.Character == characterBarista {
		if strings.Contains(lowerTranscript, "ordering coffee") || strings.Contains(lowerTranscript, "coffee") {
			return "Welcome to Buddy Café! What can I get for you today?", nil
		}
		return "Welcome to Buddy Café! What would you like to order?", nil
	}
	if strings.Contains(lowerTranscript, "ordering coffee") {
		return "Great idea! Let's practise ordering coffee together. How would you like to begin?", nil
	}
	if options.Difficulty == difficultyComplex {
		return "What a fascinating perspective! Could you elaborate on which aspects of English practice you find most rewarding?", nil
	}
	if len(history) == 2 &&
		history[0].Role == "user" && history[0].Text == "I like to practice English" &&
		history[1].Role == "buddy" && history[1].Text == "That sounds great!" {
		return "I remember your English practice.", nil
	}
	if reply, ok := nextE2EItem(ai.genericReplies, &ai.nextGenericReply); ok {
		return reply, nil
	}
	return "That sounds great!", nil
}

func (ai *e2eFakeAI) SuggestTopic(_ context.Context, exclude []string) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	questions := []string{
		"What is something you enjoyed doing this week?",
		"If you could travel anywhere tomorrow, where would you go?",
		"What is a hobby you would like to try?",
	}
	for _, question := range questions {
		if !slices.Contains(exclude, question) {
			return question, nil
		}
	}
	return fmt.Sprintf("What is something new you would like to talk about today? (%d)", len(exclude)+1), nil
}

func (ai *e2eFakeAI) turnHistory() string {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	data, _ := json.Marshal(ai.lastHistory)
	return string(data)
}

func splitE2EList(raw string) []string {
	if raw == "" {
		return nil
	}
	parts := strings.Split(raw, "||")
	items := make([]string, 0, len(parts))
	for _, part := range parts {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			items = append(items, trimmed)
		}
	}
	return items
}

func nextE2EItem(items []string, index *int) (string, bool) {
	if len(items) == 0 {
		return "", false
	}
	position := *index
	if position >= len(items) {
		position = len(items) - 1
	} else {
		*index = *index + 1
	}
	return items[position], true
}

func e2eAI() TurnAI {
	return &e2eFakeAI{
		retryTest:      os.Getenv("BUDDY_E2E_RETRY_SECOND") == "1",
		empty:          os.Getenv("BUDDY_E2E_EMPTY_TRANSCRIPT") == "1",
		transcripts:    splitE2EList(os.Getenv("BUDDY_E2E_TRANSCRIPTS")),
		genericReplies: splitE2EList(os.Getenv("BUDDY_E2E_REPLIES")),
	}
}
