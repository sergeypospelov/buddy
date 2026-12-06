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
	// transcripts, when set, are returned one per turn; the last one repeats.
	transcripts []string
	turn        int
	// reviewFailures is the number of review requests that fail with a timeout
	// before the fake starts answering.
	reviewFailures int
}

const e2eDefaultTranscript = "I like to practice English"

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
	if len(ai.transcripts) > 0 {
		transcript := ai.transcripts[min(ai.turn, len(ai.transcripts)-1)]
		ai.turn++
		return transcript, nil
	}
	return e2eDefaultTranscript, nil
}

func (ai *e2eFakeAI) Reply(_ context.Context, history []DialogueMessage, transcript string, opts ReplyOptions) (string, error) {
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
	switch opts.Partner {
	case "barista":
		return "Sure! What can I get you today? A latte or a cappuccino?", nil
	case "teacher":
		return "Good idea! Let's practise this phrase: \"Could I have a latte, please?\" Now say your own version.", nil
	}
	if opts.Opener != "" && len(history) == 0 {
		return "Interesting answer! Tell me more about it.", nil
	}
	if opts.Level == "advanced" {
		if len(history) >= 2 {
			return "I vividly recall your enthusiasm for honing your English, and it's genuinely inspiring.", nil
		}
		return "That's a splendid pursuit; what sparked your enthusiasm for it?", nil
	}
	if len(history) == 2 &&
		history[0].Role == "user" && history[0].Text == e2eDefaultTranscript &&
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

// Review returns a deterministic raw review. The handler normalizes it exactly
// like a model answer, so the E2E tests exercise the real filtering rules.
func (ai *e2eFakeAI) Review(_ context.Context, history []DialogueMessage, _ string) (Review, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	if ai.reviewFailures > 0 {
		ai.reviewFailures--
		return Review{}, context.DeadlineExceeded
	}
	review := Review{
		// An invented quote: the handler must drop it.
		Mistakes: []ReviewMistake{{Quote: "I has went", Correction: "I went", Explanation: "Выдуманная ошибка."}},
	}
	var good string
	for _, text := range userTexts(history) {
		if strings.Contains(text, "I go to") {
			review.Mistakes = append(review.Mistakes, ReviewMistake{Quote: "I go", Correction: "I went", Explanation: "Действие было вчера, поэтому нужен Past Simple: go → went."})
		} else if good == "" {
			good = text
		}
	}
	if good != "" {
		review.Highlight = &ReviewHighlight{Quote: good, Explanation: "Фраза построена правильно и звучит естественно."}
	}
	example := good
	if example == "" {
		example = userTexts(history)[0]
	}
	for i, id := range reviewCriteria {
		score := 4 - i%2
		review.Criteria = append(review.Criteria, ReviewCriterion{ID: id, Score: &score, Example: example, Explanation: "Пример показывает этот критерий в речи."})
	}
	return review, nil
}

func (ai *e2eFakeAI) PracticeTask(_ context.Context, mistake ReviewMistake) (string, error) {
	if strings.Contains(mistake.Correction, "went") {
		return "Tell me about what you did yesterday. Use the past tense in every sentence.", nil
	}
	return "Make three sentences using \"" + mistake.Correction + "\".", nil
}

func (ai *e2eFakeAI) PracticeFeedback(_ context.Context, mistake ReviewMistake, _ string, transcript string) (bool, string, error) {
	lower := " " + strings.ToLower(transcript) + " "
	if strings.Contains(lower, " "+strings.ToLower(mistake.Quote)+" ") {
		return false, "Пока не получилось: «" + mistake.Quote + "» → «" + mistake.Correction + "». Про вчерашний день нужен Past Simple.", nil
	}
	return true, "Получилось: вы использовали «" + mistake.Correction + "» правильно.", nil
}

func e2eAI() TurnAI {
	ai := &e2eFakeAI{retryTest: os.Getenv("BUDDY_E2E_RETRY_SECOND") == "1", empty: os.Getenv("BUDDY_E2E_EMPTY_TRANSCRIPT") == "1"}
	if list := os.Getenv("BUDDY_E2E_TRANSCRIPTS"); list != "" {
		ai.transcripts = strings.Split(list, "|")
	}
	if os.Getenv("BUDDY_E2E_REVIEW_FAIL_FIRST") == "1" {
		ai.reviewFailures = 1
	}
	return ai
}
