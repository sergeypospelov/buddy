//go:build e2e

package main

import (
	"context"
	"strings"
)

func sentenceContaining(text, needle string) string {
	lowerNeedle := strings.ToLower(needle)
	for _, part := range strings.Split(text, ".") {
		sentence := strings.TrimSpace(part)
		if sentence != "" && strings.Contains(strings.ToLower(sentence), lowerNeedle) {
			return sentence
		}
	}
	return ""
}

func (ai *e2eFakeAI) CreateExercise(_ context.Context, _ []DialogueMessage, item ReviewError) (ExerciseResult, error) {
	return ExerciseResult{
		Title: "Практика прошедшего времени",
		Prompt: "Расскажите, что вы делали вчера, используя прошедшее время.",
		TargetCategory: "tense",
		Hint: "Для go используйте went. Исходная трудность: " + item.Quote,
	}, nil
}

func (ai *e2eFakeAI) ExerciseFeedback(_ context.Context, _ ExerciseResult, answer string) (ExerciseFeedbackResult, error) {
	lower := strings.ToLower(answer)
	if strings.Contains(lower, "went") || strings.Contains(lower, "did") {
		return ExerciseFeedbackResult{Feedback: "Хорошая попытка: вы использовали прошедшее время.", Passed: true, Suggestion: "Повторите с другим событием вчерашнего дня."}, nil
	}
	return ExerciseFeedbackResult{Feedback: "Попробуйте ещё раз: используйте прошедшее время, например went.", Passed: false, Suggestion: "Начните с фразы: Yesterday I went..."}, nil
}

func (ai *e2eFakeAI) Review(_ context.Context, history []DialogueMessage) (ReviewResult, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	result := ReviewResult{
		Summary:   "Разбор готов: ошибок не найдено.",
		Strengths: []ReviewStrength{},
		Errors:    []ReviewError{},
	}
	userMessages := make([]string, 0, len(history))
	for _, message := range history {
		if message.Role == "user" && strings.TrimSpace(message.Text) != "" {
			userMessages = append(userMessages, message.Text)
		}
	}
	fullText := strings.Join(userMessages, "\n")

	strengthQuote := ""
	if strings.Contains(fullText, "I like to practice English") {
		strengthQuote = "I like to practice English"
	} else {
		for _, userText := range userMessages {
			for _, part := range strings.Split(userText, ".") {
				sentence := strings.TrimSpace(part)
				if sentence != "" && !strings.Contains(strings.ToLower(sentence), "goed") {
					strengthQuote = sentence
					break
				}
			}
			if strengthQuote != "" {
				break
			}
		}
	}
	if strengthQuote != "" {
		result.Strengths = append(result.Strengths, ReviewStrength{
			Quote:       strengthQuote,
			Explanation: "Вы ясно выразили мысль: фраза звучит естественно и грамматически верно.",
		})
	}

	result.Criteria = []ReviewCriterion{
		{ID: "grammar", Label: "Грамматика", Score: nil},
		{ID: "tense", Label: "Согласованность времён", Score: nil},
		{ID: "vocabulary", Label: "Словарный запас", Score: nil},
		{ID: "coherence", Label: "Связность речи", Score: nil},
	}
	grammarScore := 3
	for index := range result.Criteria {
		if result.Criteria[index].ID == "grammar" {
			result.Criteria[index].Score = &grammarScore
			result.Criteria[index].Example = "I like to practice English"
			result.Criteria[index].Explanation = "Фраза ясно строится и содержит естественно связанную мысль."
		}
	}
	if strings.Contains(strings.ToLower(fullText), "goed") {
		quote := sentenceContaining(fullText, "goed")
		if quote == "" {
			quote = strings.TrimSpace(fullText)
		}
		correction := strings.ReplaceAll(quote, "goed", "went")
		result.Errors = append(result.Errors, ReviewError{
			Quote:       quote,
			Correction:  correction,
			Explanation: "В английском языке глагол go неправильный: в прошедшем времени используется форма went, а не goed.",
		})
		result.Summary = "Разбор готов: есть удачная фраза и одна ошибка."
	}
	return result, nil
}
