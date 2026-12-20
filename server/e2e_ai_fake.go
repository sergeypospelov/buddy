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
	lastHistory        []DialogueMessage
	mu                 sync.Mutex
	retryTest          bool
	attempt            int
	transcriptCalls    int
	transcriptSequence []string
	failedAudio        [sha256.Size]byte
	failedHistory      []DialogueMessage
	empty              bool
}

func (ai *e2eFakeAI) Transcribe(_ context.Context, audio []byte) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	if len(ai.transcriptSequence) > 0 {
		index := ai.transcriptCalls
		if index >= len(ai.transcriptSequence) {
			index = len(ai.transcriptSequence) - 1
		}
		ai.transcriptCalls++
		return ai.transcriptSequence[index], nil
	}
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
	if os.Getenv("BUDDY_E2E_MEMORY") == "1" {
		return "I enjoy hiking", nil
	}
	return "I like to practice English", nil
}

func (ai *e2eFakeAI) TranscribeDetailed(ctx context.Context, audio []byte) (Transcript, error) {
	text, err := ai.Transcribe(ctx, audio)
	if err != nil || text == "" {
		return Transcript{}, err
	}
	return Transcript{Text: text, Words: timedWords(text)}, nil
}

func (ai *e2eFakeAI) Preview(_ context.Context, audio []byte) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	switch {
	case ai.empty:
		return "", nil
	case len(audio) < 6_000:
		return "I like", nil
	case len(audio) < 14_000:
		return "I like to practice", nil
	default:
		return "I like to practice English", nil
	}
}

func timedWords(text string) []Word {
	fields := strings.Fields(text)
	words := make([]Word, 0, len(fields))
	for index, field := range fields {
		words = append(words, Word{Text: field, StartMs: 200 + index*320, EndMs: 200 + index*320 + 280})
	}
	return words
}

func (ai *e2eFakeAI) Reply(_ context.Context, history []DialogueMessage, _ string, options TurnOptions) (string, error) {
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
	if options.Persona == personaBarista {
		return "Sure! What would you like to order?", nil
	}
	if options.Level == levelAdvanced {
		return "That sounds great! I'd love to hear more about your experience.", nil
	}
	if len(history) == 2 &&
		history[0].Role == "user" && history[0].Text == "I like to practice English" &&
		history[1].Role == "buddy" && history[1].Text == "That sounds great!" {
		return "I remember your English practice.", nil
	}
	return "That sounds great!", nil
}

func (ai *e2eFakeAI) Topic(_ context.Context, previous string) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	for _, question := range []string{
		"What did you do last weekend?",
		"What are you planning for your next day off?",
		"What kind of food do you enjoy cooking?",
	} {
		if question != previous {
			return question, nil
		}
	}
	return "What would you like to talk about?", nil
}

func (ai *e2eFakeAI) TopicWithMemories(ctx context.Context, previous string, memories []string) (string, error) {
	for _, fact := range memories {
		lower := strings.ToLower(fact)
		if strings.Contains(lower, "hiking") || strings.Contains(lower, "hike") {
			return "What do you enjoy most about hiking?", nil
		}
	}
	return ai.Topic(ctx, previous)
}

func (ai *e2eFakeAI) Review(_ context.Context, messages []ReviewMessage, _ []string) (Review, error) {
	review := Review{Praise: []ReviewNote{}, Corrections: []Correction{}}
	var userMessages []ReviewMessage
	userWords := 0
	for _, message := range messages {
		if message.Role == "user" {
			userMessages = append(userMessages, message)
			userWords += len(strings.Fields(message.Text))
		}
	}
	if len(userMessages) > 0 {
		review.Praise = append(review.Praise, ReviewNote{
			Quote:       userMessages[0].Text,
			Explanation: "A clear and natural phrase that keeps the conversation moving.",
		})
	}
	for index, message := range messages {
		if message.Role != "user" {
			continue
		}
		if strings.Contains(strings.ToLower(message.Text), "practice english") {
			review.Corrections = append(review.Corrections, Correction{
				MessageIndex: index,
				Quote:        "practice English",
				Correction:   "practise English",
				Explanation:  "In British English the verb is spelled “practise”.",
				Category:     "grammar",
				Word:         "practice",
			})
		}
	}
	value := func(score int) *int { return &score }
	evidence := ""
	if len(userMessages) > 0 {
		evidence = userMessages[0].Text
	}
	if len(userMessages) >= 2 && userWords >= 10 {
		review.Scores = []Score{
			{Criterion: "grammar", Value: value(82), Evidence: evidence, Explanation: "Mostly accurate simple sentences."},
			{Criterion: "tense", Value: value(78), Evidence: evidence, Explanation: "The main tenses are used consistently."},
			{Criterion: "vocabulary", Value: value(75), Evidence: evidence, Explanation: "Everyday words fit the topic."},
			{Criterion: "cohesion", Value: value(80), Evidence: evidence, Explanation: "The answer follows the question logically."},
		}
	} else {
		review.Scores = []Score{
			{Criterion: "grammar"}, {Criterion: "tense"}, {Criterion: "vocabulary"}, {Criterion: "cohesion"},
		}
	}
	return review, nil
}

func (ai *e2eFakeAI) Practice(_ context.Context, category, _ string) (string, error) {
	return "Tell me about your last weekend in three sentences. Practise " + category + ".", nil
}

func (ai *e2eFakeAI) PracticeFeedback(_ context.Context, _, answer, _ string) (string, error) {
	return "Хорошая попытка! «" + answer + "» понятно. Добавьте ещё одно предложение с той же конструкцией.", nil
}

func (ai *e2eFakeAI) turnHistory() string {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	data, _ := json.Marshal(ai.lastHistory)
	return string(data)
}

func e2eAI() TurnAI {
	var transcriptSequence []string
	for _, text := range strings.Split(os.Getenv("BUDDY_E2E_TRANSCRIPTS"), "|") {
		if text = strings.TrimSpace(text); text != "" {
			transcriptSequence = append(transcriptSequence, text)
		}
	}
	return &e2eFakeAI{
		retryTest:          os.Getenv("BUDDY_E2E_RETRY_SECOND") == "1",
		empty:              os.Getenv("BUDDY_E2E_EMPTY_TRANSCRIPT") == "1",
		transcriptSequence: transcriptSequence,
	}
}
