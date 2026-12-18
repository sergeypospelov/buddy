//go:build !e2e

package main

import (
	"os"
	"strings"
)

func speechSynthesizerFromEnv() SpeechSynthesizer {
	apiKey := strings.TrimSpace(os.Getenv("ELEVENLABS_API_KEY"))
	voiceID := strings.TrimSpace(os.Getenv("ELEVENLABS_VOICE_ID"))
	if apiKey == "" || voiceID == "" {
		return nil
	}
	modelID := strings.TrimSpace(os.Getenv("ELEVENLABS_MODEL_ID"))
	return NewElevenLabs(apiKey, voiceID, modelID)
}
