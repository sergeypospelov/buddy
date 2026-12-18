//go:build e2e

package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math"
	"os"
	"slices"
	"strings"
	"sync"
)

type e2eFakeAI struct {
	lastHistory      []DialogueMessage
	mu               sync.Mutex
	retryTest        bool
	replyAttempt     int
	failedHistory    []DialogueMessage
	failedTranscript string
	failedComplexity SpeechComplexity
	failedCharacter  Character
	empty            bool
}

func (ai *e2eFakeAI) Transcribe(_ context.Context, audio []byte) (Transcription, error) {
	if len(audio) == 0 {
		return Transcription{}, errors.New("missing recording")
	}
	if ai.empty {
		return Transcription{}, nil
	}
	return Transcription{
		Text: "I like to practice English",
		Words: []WordTiming{
			{Word: "I", StartMs: 0, EndMs: 120, Reliable: true},
			{Word: "like", StartMs: 120, EndMs: 300, Reliable: true},
			{Word: "to", StartMs: 300, EndMs: 380, Reliable: true},
			{Word: "practice", StartMs: 380, EndMs: 720, Reliable: true},
			{Word: "English", StartMs: 720, EndMs: 1100, Reliable: true},
		},
	}, nil
}

func (ai *e2eFakeAI) Reply(_ context.Context, history []DialogueMessage, transcript string, complexity SpeechComplexity, character Character) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	if ai.retryTest {
		ai.replyAttempt++
		switch {
		case ai.replyAttempt >= 2 && ai.replyAttempt <= 4:
			// Fail the whole automatic retry of the second turn so the UI falls back to «Повторить».
			if ai.replyAttempt == 2 {
				ai.failedHistory = slices.Clone(history)
				ai.failedTranscript = transcript
				ai.failedComplexity = complexity
				ai.failedCharacter = character
			}
			return "", context.DeadlineExceeded
		case ai.replyAttempt > 4:
			if ai.failedTranscript != transcript || !slices.Equal(ai.failedHistory, history) || ai.failedComplexity != complexity || ai.failedCharacter != character {
				return "", errors.New("reply changed on retry")
			}
		}
	}
	ai.lastHistory = append([]DialogueMessage(nil), history...)
	lowerTranscript := strings.ToLower(transcript)
	if strings.Contains(lowerTranscript, "your name") || strings.Contains(lowerTranscript, "who are you") {
		return "My name is Buddy.", nil
	}
	switch character {
	case CharacterBarista:
		return "Welcome! What can I get for you today?", nil
	case CharacterTeacher:
		return "Great choice! Let's practise the phrase: I'd like a coffee, please.", nil
	}
	if complexity == SpeechComplex {
		return "What a delightful way to keep honing your English!", nil
	}
	if len(history) == 2 &&
		history[0].Role == "user" && history[0].Text == "I like to practice English" &&
		history[1].Role == "buddy" && history[1].Text == "That sounds great!" {
		return "I remember your English practice.", nil
	}
	return "That sounds great!", nil
}

func (ai *e2eFakeAI) Review(_ context.Context, history []DialogueMessage) (Review, error) {
	review := Review{Mistakes: []ReviewMistake{}}
	lastUser := ""
	for i := len(history) - 1; i >= 0; i-- {
		if history[i].Role == "user" {
			lastUser = history[i].Text
			break
		}
	}
	if lastUser == "" {
		return review, nil
	}
	if strings.Contains(lastUser, "Yesterday I go") {
		review.Mistakes = append(review.Mistakes, ReviewMistake{
			Quote:       lastUser,
			Word:        "go",
			Correction:  "Yesterday I went to the cafe",
			Explanation: "В прошедшем времени глагол go меняется на went.",
		})
		review.Praise = ReviewPraise{Quote: lastUser, Explanation: "Понятная попытка высказаться."}
		return review, nil
	}
	if strings.Contains(strings.ToLower(lastUser), "what is your favorite football player") {
		review.Mistakes = append(review.Mistakes, ReviewMistake{
			Quote:       lastUser,
			Word:        "What",
			Correction:  "Who is your favorite football player?",
			Explanation: "О человеке спрашивают who, а не what.",
		})
		review.Praise = ReviewPraise{Quote: lastUser, Explanation: "Понятный вопрос о предпочтениях."}
		return review, nil
	}
	review.Praise = ReviewPraise{Quote: lastUser, Explanation: "Простая и понятная фраза о своей практике."}
	return review, nil
}

// Speak returns a deterministic WAV: loud tone, audible pause, then louder tone,
// so mouth animation can be asserted against real audio amplitude.
func (ai *e2eFakeAI) Speak(_ context.Context, _ string) ([]byte, error) {
	const rate = 16000
	frames := rate * 13 / 10
	samples := make([]int16, frames)
	for i := range samples {
		t := float64(i) / rate
		amplitude := 0.0
		switch {
		case t < 0.4:
			amplitude = 0.5
		case t >= 0.9:
			amplitude = 0.9
		}
		if amplitude > 0 {
			samples[i] = int16(amplitude * 32767 * math.Sin(2*math.Pi*440*t))
		}
	}
	return encodeWAV(samples, rate), nil
}

func encodeWAV(samples []int16, rate int) []byte {
	dataSize := len(samples) * 2
	var buf bytes.Buffer
	buf.WriteString("RIFF")
	binary.Write(&buf, binary.LittleEndian, uint32(36+dataSize))
	buf.WriteString("WAVEfmt ")
	binary.Write(&buf, binary.LittleEndian, uint32(16))
	binary.Write(&buf, binary.LittleEndian, uint16(1))
	binary.Write(&buf, binary.LittleEndian, uint16(1))
	binary.Write(&buf, binary.LittleEndian, uint32(rate))
	binary.Write(&buf, binary.LittleEndian, uint32(rate*2))
	binary.Write(&buf, binary.LittleEndian, uint16(2))
	binary.Write(&buf, binary.LittleEndian, uint16(16))
	buf.WriteString("data")
	binary.Write(&buf, binary.LittleEndian, uint32(dataSize))
	binary.Write(&buf, binary.LittleEndian, samples)
	return buf.Bytes()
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
