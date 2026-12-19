//go:build e2e

package main

import (
	"context"
	"errors"
	"os"
)

type e2eSpeechSynthesizer struct{}

func speechSynthesizerFromEnv() SpeechSynthesizer {
	if os.Getenv("BUDDY_E2E_TTS") != "1" {
		return nil
	}
	return e2eSpeechSynthesizer{}
}

func (e2eSpeechSynthesizer) Synthesize(_ context.Context, _ string) ([]byte, error) {
	if os.Getenv("BUDDY_E2E_TTS_FAILURE") == "1" {
		return nil, errors.New("test TTS failure")
	}
	if os.Getenv("BUDDY_E2E_TTS_DECODE_FAILURE") == "1" {
		return []byte("ID3not-a-decodable-audio-stream"), nil
	}
	if os.Getenv("BUDDY_E2E_TTS_FIXTURE") == "speech-sync" {
		return os.ReadFile("e2e/fixtures/speech-sync.mp3")
	}
	return os.ReadFile("e2e/fixtures/tts-test-tone.mp3")
}
