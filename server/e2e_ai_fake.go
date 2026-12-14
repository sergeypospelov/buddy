//go:build e2e

package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

type e2eFakeAI struct {
	lastHistory      []DialogueMessage
	lastOptions      ReplyOptions
	mu               sync.Mutex
	retryTest        bool
	attempt          int
	failedAudio      [sha256.Size]byte
	failedHistory    []DialogueMessage
	empty            bool
	transcripts      []string
	transcriptAt     int
	draftTranscripts []string
	draftAt          int
	reviewFail       bool
	invented         bool
	criteriaInvented bool
	replyFailOnce    bool
	replyFailures    int
	replyDelay       time.Duration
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
	if ai.transcriptAt < len(ai.transcripts) {
		transcript := ai.transcripts[ai.transcriptAt]
		ai.transcriptAt++
		return transcript, nil
	}
	return "I like to practice English", nil
}

func (ai *e2eFakeAI) Reply(_ context.Context, history []DialogueMessage, transcript string, opts ReplyOptions) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	if ai.replyDelay > 0 {
		time.Sleep(ai.replyDelay)
	}
	if ai.replyFailOnce && ai.replyFailures == 0 {
		ai.replyFailures++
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
	ai.lastOptions = opts
	lower := strings.ToLower(transcript)
	if opts.Opener != "" && len(history) == 0 {
		return "Interesting answer! Tell me more about it.", nil
	}
	if len(history) == 2 &&
		history[0].Role == "user" && history[0].Text == "I like to practice English" &&
		history[1].Role == "buddy" && history[1].Text == "That sounds great!" &&
		opts.Partner == "buddy" && opts.Level == "simple" {
		return "I remember your English practice.", nil
	}
	if opts.Level == "complex" {
		switch opts.Partner {
		case "barista":
			return "That is a splendid choice; would you care for a pastry with that?", nil
		case "teacher":
			return "Excellent; let us refine that phrase further, shall we?", nil
		default:
			return "That's a splendid pursuit; what sparked your enthusiasm for it?", nil
		}
	}
	switch opts.Partner {
	case "barista":
		if strings.Contains(lower, "coffee") {
			return "What can I get for you today?", nil
		}
		return "Welcome in! What can I get for you today?", nil
	case "teacher":
		if strings.Contains(lower, "coffee") {
			return `Let's practise this phrase: "Could I have a latte, please?"`, nil
		}
		return "Let's practise one useful phrase together.", nil
	default:
		return "That sounds great!", nil
	}
}

func (ai *e2eFakeAI) TranscribeDraft(_ context.Context, audio []byte) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	if len(audio) == 0 {
		return "", errors.New("missing recording")
	}
	if ai.empty {
		return "", nil
	}
	if ai.draftAt < len(ai.draftTranscripts) {
		transcript := ai.draftTranscripts[ai.draftAt]
		ai.draftAt++
		return transcript, nil
	}
	if len(ai.draftTranscripts) > 0 {
		return ai.draftTranscripts[len(ai.draftTranscripts)-1], nil
	}
	return "", nil
}

func (ai *e2eFakeAI) turnHistory() string {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	data, _ := json.Marshal(ai.lastHistory)
	return string(data)
}

func (ai *e2eFakeAI) turnOptions() string {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	data, _ := json.Marshal(ai.lastOptions)
	return string(data)
}

func (ai *e2eFakeAI) Review(_ context.Context, history []DialogueMessage, _ string, _ ReplyOptions) (Review, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	if ai.reviewFail {
		return Review{}, context.DeadlineExceeded
	}
	texts := userTexts(history)
	if len(texts) == 0 {
		return Review{}, errors.New("nothing to review")
	}
	if ai.invented {
		return Review{
			Highlight: &ReviewHighlight{Quote: texts[0], Explanation: "Фраза понятна и уместна в разговоре."},
			Mistakes: []ReviewMistake{{
				Quote:       "This sentence was never said",
				Correction:  "This is invented",
				Explanation: "Это замечание не должно попасть в ответ.",
			}},
		}, nil
	}
	review := Review{
		Highlight: &ReviewHighlight{Quote: texts[0], Explanation: "Фраза понятна и уместна в разговоре."},
		Mistakes:  []ReviewMistake{},
	}
	lower := strings.ToLower(texts[0])
	if strings.Contains(lower, "yesterday i go") {
		review.Mistakes = append(review.Mistakes, ReviewMistake{
			Quote:       "I go",
			Correction:  "I went",
			Explanation: "Для действия, завершённого вчера, нужно прошедшее время.",
		})
	}
	words := countUserWords(history)
	for _, id := range reviewCriteria {
		if words < minWordsForScores {
			review.Criteria = append(review.Criteria, ReviewCriterion{ID: id})
			continue
		}
		score := 4
		example := texts[0]
		if ai.criteriaInvented {
			example = "This example was never said by the learner"
		}
		review.Criteria = append(review.Criteria, ReviewCriterion{
			ID:          id,
			Score:       &score,
			Example:     example,
			Explanation: "Пример из разговора подтверждает эту оценку.",
		})
	}
	return review, nil
}

func (ai *e2eFakeAI) PracticeTask(_ context.Context, mistake ReviewMistake) (string, error) {
	if strings.Contains(strings.ToLower(mistake.Explanation), "прошедшее") || strings.Contains(mistake.Correction, "went") {
		return "Tell me about three things you did yesterday.", nil
	}
	return "Use the corrected phrase in a short answer about your day.", nil
}

func (ai *e2eFakeAI) PracticeFeedback(_ context.Context, mistake ReviewMistake, _, transcript string) (bool, string, error) {
	lower := strings.ToLower(transcript)
	success := strings.Contains(lower, "went") || strings.Contains(lower, "did") || strings.Contains(lower, "was")
	if success {
		return true, "Получилось: вы использовали нужную форму в прошедшем времени.", nil
	}
	return false, "Пока не получилось: в ответе снова стоит «" + mistake.Quote + "». Нужно «" + mistake.Correction + "».", nil
}

func e2eAI() TurnAI {
	transcripts := []string{}
	for _, item := range strings.Split(os.Getenv("BUDDY_E2E_TRANSCRIPTS"), "|") {
		if strings.TrimSpace(item) != "" {
			transcripts = append(transcripts, strings.TrimSpace(item))
		}
	}
	drafts := []string{}
	for _, item := range strings.Split(os.Getenv("BUDDY_E2E_DRAFTS"), "|") {
		if strings.TrimSpace(item) != "" {
			drafts = append(drafts, strings.TrimSpace(item))
		}
	}
	replyDelay := time.Duration(0)
	if milliseconds, err := strconv.Atoi(os.Getenv("BUDDY_E2E_REPLY_DELAY_MS")); err == nil && milliseconds > 0 {
		replyDelay = time.Duration(milliseconds) * time.Millisecond
	}
	return &e2eFakeAI{
		retryTest:        os.Getenv("BUDDY_E2E_RETRY_SECOND") == "1",
		empty:            os.Getenv("BUDDY_E2E_EMPTY_TRANSCRIPT") == "1",
		transcripts:      transcripts,
		draftTranscripts: drafts,
		reviewFail:       os.Getenv("BUDDY_E2E_REVIEW_FAIL") == "1",
		invented:         os.Getenv("BUDDY_E2E_INVENTED_REVIEW") == "1",
		criteriaInvented: os.Getenv("BUDDY_E2E_CRITERIA_INVENTED") == "1",
		replyFailOnce:    os.Getenv("BUDDY_E2E_REPLY_FAIL_ONCE") == "1",
		replyDelay:       replyDelay,
	}
}
