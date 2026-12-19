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
	learning      bool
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
	if ai.learning {
		return "Yesterday I go to the cafe.", nil
	}
	return "I like to practice English", nil
}

func (ai *e2eFakeAI) Reply(_ context.Context, history []DialogueMessage, _ string) (string, error) {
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

func (ai *e2eFakeAI) ReplyWithSettings(ctx context.Context, history []DialogueMessage, transcript string, settings ConversationSettings) (string, error) {
	reply, err := ai.Reply(ctx, history, transcript)
	if err != nil || !ai.learning {
		return reply, err
	}
	if settings.Level == "advanced" {
		switch settings.Partner {
		case "barista":
			return "Welcome! Would you prefer our house blend or something more adventurous?", nil
		case "teacher":
			return "Let's practise a more elaborate way to place your order.", nil
		default:
			return "That sounds delightful! Which drink would you recommend?", nil
		}
	}
	switch settings.Partner {
	case "barista":
		return "Welcome! What would you like to drink?", nil
	case "teacher":
		return "Let's practise ordering a coffee.", nil
	default:
		return "Nice! What did you order?", nil
	}
}

func (ai *e2eFakeAI) Review(_ context.Context, history []DialogueMessage) (Review, error) {
	seven, four := 7, 4
	quote := "Yesterday I go to the cafe."
	return Review{
		Strengths: []Strength{{Quote: "Yesterday", Explanation: "Понятно, когда произошло событие."}},
		Issues:    []Issue{{Quote: quote, Correction: "Yesterday I went to the cafe.", Explanation: "После Yesterday нужен прошедший глагол went.", Category: "tenses"}},
		Criteria: []Criterion{
			{Name: "grammar", Score: &seven, Example: quote, Explanation: "Понятная структура предложения."},
			{Name: "tenses", Score: &four, Example: quote, Explanation: "Вчерашнее событие требует прошедшего времени."},
			{Name: "vocabulary", Score: &seven, Example: quote, Explanation: "Подходящая лексика про посещение кафе."},
			{Name: "coherence", Score: nil, Explanation: "Недостаточно данных"},
		},
	}, nil
}

func (ai *e2eFakeAI) Practice(_ context.Context, request PracticeRequest) (PracticeResult, error) {
	result := PracticeResult{Prompt: "Tell me what you did yesterday."}
	if request.Answer != "" {
		result.Feedback = "Используйте глагол в прошедшем времени."
		if strings.Contains(strings.ToLower(request.Answer), "went") {
			result.Feedback = "Отлично, went — прошедшее время."
		}
	}
	return result, nil
}

func (ai *e2eFakeAI) turnHistory() string {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	data, _ := json.Marshal(ai.lastHistory)
	return string(data)
}

func e2eAI() TurnAI {
	return &e2eFakeAI{retryTest: os.Getenv("BUDDY_E2E_RETRY_SECOND") == "1", empty: os.Getenv("BUDDY_E2E_EMPTY_TRANSCRIPT") == "1", learning: os.Getenv("BUDDY_E2E_LEARNING") == "1"}
}
