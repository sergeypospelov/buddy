package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	elevenLabsBaseURL = "https://api.elevenlabs.io"
	elevenLabsModel   = "eleven_multilingual_v2"
	maxSpeechAudio    = 10 << 20
)

var (
	ErrSpeechProvider = errors.New("speech provider unavailable")
	ErrSpeechAudio    = errors.New("invalid speech audio")
)

type SpeechSynthesizer interface {
	Synthesize(context.Context, string) ([]byte, error)
}

type speechHTTPClient interface {
	Do(*http.Request) (*http.Response, error)
}

type ElevenLabs struct {
	apiKey   string
	voiceID  string
	modelID  string
	baseURL  string
	client   speechHTTPClient
	deadline time.Duration
}

func NewElevenLabs(apiKey, voiceID, modelID string) *ElevenLabs {
	if modelID == "" {
		modelID = elevenLabsModel
	}
	return &ElevenLabs{
		apiKey: apiKey, voiceID: voiceID, modelID: modelID,
		baseURL: elevenLabsBaseURL, client: &http.Client{}, deadline: 45 * time.Second,
	}
}

func NewElevenLabsAt(apiKey, voiceID, modelID, baseURL string, client speechHTTPClient) *ElevenLabs {
	provider := NewElevenLabs(apiKey, voiceID, modelID)
	provider.baseURL = strings.TrimRight(baseURL, "/")
	provider.client = client
	return provider
}

func (e *ElevenLabs) Synthesize(ctx context.Context, text string) ([]byte, error) {
	base, err := url.Parse(e.baseURL)
	if err != nil {
		return nil, ErrSpeechProvider
	}
	base.Path = strings.TrimRight(base.Path, "/") + "/v1/text-to-speech/" + url.PathEscape(e.voiceID)
	query := base.Query()
	query.Set("output_format", "mp3_44100_128")
	base.RawQuery = query.Encode()

	body, err := json.Marshal(struct {
		Text    string `json:"text"`
		ModelID string `json:"model_id"`
	}{Text: text, ModelID: e.modelID})
	if err != nil {
		return nil, ErrSpeechProvider
	}
	requestCtx := ctx
	cancel := func() {}
	if e.deadline > 0 {
		requestCtx, cancel = context.WithTimeout(ctx, e.deadline)
	}
	defer cancel()
	request, err := http.NewRequestWithContext(requestCtx, http.MethodPost, base.String(), bytes.NewReader(body))
	if err != nil {
		return nil, ErrSpeechProvider
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("xi-api-key", e.apiKey)
	client := e.client
	if client == nil {
		client = http.DefaultClient
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, ErrSpeechProvider
	}
	defer response.Body.Close()
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
		return nil, ErrSpeechProvider
	}
	mediaType, _, err := mime.ParseMediaType(response.Header.Get("Content-Type"))
	if err != nil || mediaType != "audio/mpeg" && mediaType != "audio/mp3" {
		return nil, ErrSpeechAudio
	}
	audio, err := io.ReadAll(io.LimitReader(response.Body, maxSpeechAudio+1))
	if err != nil || len(audio) == 0 || len(audio) > maxSpeechAudio || !isMP3Audio(audio) {
		return nil, ErrSpeechAudio
	}
	return audio, nil
}

func isMP3Audio(audio []byte) bool {
	if len(audio) >= 3 && string(audio[:3]) == "ID3" {
		return true
	}
	return len(audio) >= 2 && audio[0] == 0xff && audio[1]&0xe0 == 0xe0
}
