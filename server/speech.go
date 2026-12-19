package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"
)

const maxSpeechBytes = 16 << 20

func synthesizeSpeech(ctx context.Context, text string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	dir, err := os.MkdirTemp("", "buddy-speech-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	var input string
	if runtime.GOOS == "darwin" {
		textPath := filepath.Join(dir, "speech.txt")
		if err = os.WriteFile(textPath, []byte(text), 0600); err != nil {
			return nil, err
		}
		input = filepath.Join(dir, "speech.aiff")
		if err = exec.CommandContext(ctx, "say", "-v", "Samantha", "-o", input, "-f", textPath).Run(); err != nil {
			return nil, err
		}
	} else {
		engine, lookErr := exec.LookPath("espeak-ng")
		if lookErr != nil {
			engine, lookErr = exec.LookPath("espeak")
		}
		if lookErr != nil {
			return nil, lookErr
		}
		input = filepath.Join(dir, "speech-original.wav")
		cmd := exec.CommandContext(ctx, engine, "--stdin", "-v", "en-us", "-w", input)
		cmd.Stdin = strings.NewReader(text)
		if err = cmd.Run(); err != nil {
			return nil, err
		}
	}
	output := filepath.Join(dir, "speech.wav")
	if err = exec.CommandContext(ctx, "ffmpeg", "-nostdin", "-v", "error", "-i", input, "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", "-f", "wav", output).Run(); err != nil {
		return nil, err
	}
	info, err := os.Stat(output)
	if err != nil || info.Size() > maxSpeechBytes || info.Size() <= 44 {
		return nil, fmt.Errorf("invalid generated speech")
	}
	return os.ReadFile(output)
}

func newSpeechHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			Text string `json:"text"`
		}
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<10))
		if decoder.Decode(&request) != nil || decoder.Decode(new(any)) != io.EOF || strings.TrimSpace(request.Text) == "" || utf8.RuneCountInString(request.Text) > 4000 {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		audio, err := synthesizeSpeech(r.Context(), request.Text)
		if err != nil {
			writeTurnError(w, turnError{"speech_unavailable", http.StatusBadGateway})
			return
		}
		w.Header().Set("Content-Type", "audio/wav")
		w.Header().Set("Cache-Control", "no-store")
		w.Write(audio)
	})
}
