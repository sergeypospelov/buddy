package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const (
	maxSpeakBody = 64 << 10
	maxSpeakText = 2000
	speakTimeout = 15 * time.Second
)

// Speaker turns a Buddy reply into playable WAV audio.
type Speaker interface {
	Speak(context.Context, string) ([]byte, error)
}

func (g *Groq) Speak(ctx context.Context, text string) ([]byte, error) {
	return fliteSpeech(ctx, text)
}

// fliteSpeech synthesizes speech locally with ffmpeg's flite filter, pitches it
// up slightly for Buddy's cartoon voice and slows the delivery down.
func fliteSpeech(ctx context.Context, text string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, speakTimeout)
	defer cancel()
	dir, err := os.MkdirTemp("", "buddy-speak-")
	if err != nil {
		return nil, fmt.Errorf("create speech dir: %w", err)
	}
	defer os.RemoveAll(dir)
	textPath := filepath.Join(dir, "text.txt")
	if err := os.WriteFile(textPath, []byte(text), 0o600); err != nil {
		return nil, fmt.Errorf("write speech text: %w", err)
	}
	cmd := exec.CommandContext(ctx, "ffmpeg", "-nostdin", "-v", "error",
		"-f", "lavfi", "-i", "flite=textfile="+textPath+":voice=slt",
		"-af", "asetrate=16000*1.18,aresample=24000,atempo=0.72",
		"-ar", "24000", "-ac", "1", "-f", "wav", "pipe:1")
	var out bytes.Buffer
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, fmt.Errorf("synthesize speech: %w", err)
	}
	if out.Len() == 0 {
		return nil, fmt.Errorf("synthesize speech: empty audio")
	}
	return out.Bytes(), nil
}

func newSpeakHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, maxSpeakBody+1))
		if err != nil || len(body) > maxSpeakBody {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		var request struct {
			Text string `json:"text"`
		}
		if json.Unmarshal(body, &request) != nil {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		text := strings.TrimSpace(request.Text)
		if text == "" || len(text) > maxSpeakText {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		speaker, ok := ai.(Speaker)
		if !ok || ai == nil {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		audio, err := speaker.Speak(r.Context(), text)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		w.Header().Set("Content-Type", "audio/wav")
		w.Header().Set("Cache-Control", "no-store")
		if _, err := w.Write(audio); err != nil {
			return
		}
	})
}
