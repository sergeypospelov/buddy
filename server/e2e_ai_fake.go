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
	lastHistory    []DialogueMessage
	lastOptions    TurnOptions
	mu             sync.Mutex
	retryTest      bool
	attempt        int
	failedAudio    [sha256.Size]byte
	failedHistory  []DialogueMessage
	empty          bool
	transcriptText string
	reviewIssue    bool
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
	if ai.transcriptText != "" {
		return ai.transcriptText, nil
	}
	return "I like to practice English", nil
}

func (ai *e2eFakeAI) Reply(ctx context.Context, history []DialogueMessage, transcript string) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	opts := turnOptionsFromContext(ctx)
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
	ai.lastOptions = opts
	if opts.Persona == "barista" {
		if opts.Difficulty == "advanced" {
			return "Welcome in! Which specialty coffee roast or seasonal beverage catches your eye today?", nil
		}
		return "Welcome in! What kind of coffee would you like to order today?", nil
	}
	if opts.Difficulty == "advanced" {
		return "That sounds remarkably rewarding — cultivating a daily speaking habit truly accelerates fluency.", nil
	}
	if len(history) == 2 &&
		history[0].Role == "user" && history[0].Text == "I like to practice English" &&
		history[1].Role == "buddy" && history[1].Text == "That sounds great!" {
		return "I remember your English practice.", nil
	}
	if strings.Contains(strings.ToLower(transcript), "coffee") {
		return "Great phrase! Let's practice ordering coffee step by step — how would you greet the barista?", nil
	}
	return "That sounds great!", nil
}

func (ai *e2eFakeAI) Review(_ context.Context, history []DialogueMessage) (ReviewResponse, error) {
	var userMessages []string
	for _, msg := range history {
		if msg.Role == "user" {
			userMessages = append(userMessages, msg.Text)
		}
	}
	first := userMessages[0]
	score4 := 4
	score5 := 5
	issues := []ReviewIssue{}
	lowerFirst := strings.ToLower(first)
	if ai.reviewIssue || (strings.Contains(lowerFirst, "yesterday") && strings.Contains(lowerFirst, " go ")) {
		issues = append(issues, ReviewIssue{
			Quote:       first,
			Correction:  "I went to the café yesterday.",
			Explanation: "Для завершённого действия в прошлом используйте форму прошедшего времени «went» вместо «go».",
		})
	}
	grammarScore := score5
	if len(issues) > 0 {
		grammarScore = score4
	}
	criteria := []ReviewCriterion{
		{
			ID:          "grammar",
			Label:       "Грамматика",
			Score:       &grammarScore,
			Status:      "scored",
			Example:     first,
			Explanation: "Фраза грамматически понятна; проверены порядок слов и форма глагола.",
		},
		{
			ID:          "vocabulary",
			Label:       "Словарный запас",
			Score:       &score4,
			Status:      "scored",
			Example:     first,
			Explanation: "Использована уместная повседневная лексика по теме разговора.",
		},
	}
	if len(userMessages) >= 2 {
		second := userMessages[len(userMessages)-1]
		criteria = append(criteria,
			ReviewCriterion{
				ID:          "tense_consistency",
				Label:       "Согласованность времён",
				Score:       &score4,
				Status:      "scored",
				Example:     second,
				Explanation: "В нескольких репликах сохраняется единый временной план высказывания.",
			},
			ReviewCriterion{
				ID:          "coherence",
				Label:       "Связность речи",
				Score:       &score4,
				Status:      "scored",
				Example:     second,
				Explanation: "Последующая реплика логически продолжает начатую тему разговора.",
			},
		)
	} else {
		criteria = append(criteria,
			ReviewCriterion{
				ID:          "tense_consistency",
				Label:       "Согласованность времён",
				Score:       nil,
				Status:      "insufficient_data",
				Example:     "",
				Explanation: "Недостаточно данных: в разговоре только одна реплика пользователя.",
			},
			ReviewCriterion{
				ID:          "coherence",
				Label:       "Связность речи",
				Score:       nil,
				Status:      "insufficient_data",
				Example:     "",
				Explanation: "Недостаточно данных: нужен хотя бы ещё один ход для оценки связности.",
			},
		)
	}

	return ReviewResponse{
		Strength: ReviewStrength{
			Quote:       first,
			Explanation: "Естественная и понятная формулировка, хорошо подходящая для начала беседы.",
		},
		Issues:   issues,
		Criteria: criteria,
	}, nil
}

func (ai *e2eFakeAI) Exercise(_ context.Context, issue ReviewIssue, answer string) (ExerciseResponse, error) {
	isPastTense := strings.Contains(strings.ToLower(issue.Correction), "went") ||
		strings.Contains(strings.ToLower(issue.Explanation), "прошедш")
	prompt := "Write one short sentence practicing this phrase: " + issue.Correction
	if isPastTense {
		prompt = "Tell me what you did yesterday in 1-2 sentences using the past tense."
	}
	if strings.TrimSpace(answer) == "" {
		return ExerciseResponse{Prompt: prompt}, nil
	}
	lowerAnswer := strings.ToLower(answer)
	if isPastTense {
		if strings.Contains(lowerAnswer, "went") || strings.Contains(lowerAnswer, "saw") || strings.Contains(lowerAnswer, "visited") || strings.Contains(lowerAnswer, "watched") || strings.Contains(lowerAnswer, "drank") {
			return ExerciseResponse{
				Prompt:   prompt,
				Feedback: "Отлично! Вы уверенно использовали прошедшее время в своём ответе.",
			}, nil
		}
		return ExerciseResponse{
			Prompt:   prompt,
			Feedback: "Попробуйте ещё раз и замените глагол на форму прошедшего времени, например «went» или «visited».",
		}, nil
	}
	return ExerciseResponse{
		Prompt:   prompt,
		Feedback: "Хорошая попытка! Вы отработали отмеченную конструкцию; можно попробовать сформулировать ещё один пример.",
	}, nil
}

func (ai *e2eFakeAI) turnHistory() string {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	data, _ := json.Marshal(ai.lastHistory)
	return string(data)
}

func (ai *e2eFakeAI) turnOptions() TurnOptions {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	return ai.lastOptions
}

func e2eAI() TurnAI {
	return &e2eFakeAI{
		retryTest:      os.Getenv("BUDDY_E2E_RETRY_SECOND") == "1",
		empty:          os.Getenv("BUDDY_E2E_EMPTY_TRANSCRIPT") == "1",
		transcriptText: os.Getenv("BUDDY_E2E_TRANSCRIPT"),
		reviewIssue:    os.Getenv("BUDDY_E2E_REVIEW_WITH_ISSUE") == "1",
	}
}
