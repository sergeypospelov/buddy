package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"os/exec"
	"strings"
	"time"
)

const (
	groqBaseURL        = "https://api.groq.com/openai/v1"
	transcriptionModel = "whisper-large-v3-turbo"
	chatModel          = "openai/gpt-oss-20b"
)

var (
	ErrGroqUpstream  = errors.New("groq upstream failure")
	ErrGroqRateLimit = errors.New("groq rate limit")
	ErrGroqResponse  = errors.New("invalid groq response")
)

type DialogueMessage struct {
	Role string `json:"role"`
	Text string `json:"text"`
}

type groqHTTPClient interface {
	Do(*http.Request) (*http.Response, error)
}

type Groq struct {
	apiKey   string
	baseURL  string
	client   groqHTTPClient
	deadline time.Duration
}

func NewGroq(apiKey string) *Groq {
	return NewGroqAt(apiKey, groqBaseURL)
}

func NewGroqAt(apiKey, baseURL string) *Groq {
	return &Groq{
		apiKey: apiKey, baseURL: strings.TrimRight(baseURL, "/"),
		client: &http.Client{}, deadline: 45 * time.Second,
	}
}

// PCM is streamed, not buffered. A single nonzero 16-bit sample is sufficient:
// this is a digital silence check, not a loudness gate for quiet speakers.
type pcmProbe struct{ hasSamples, hasSignal bool }

func (p *pcmProbe) Write(b []byte) (int, error) {
	if len(b) != 0 {
		p.hasSamples = true
		if !p.hasSignal {
			p.hasSignal = len(bytes.Trim(b, "\x00")) != 0
		}
	}
	return len(b), nil
}

func checkDigitalSilence(ctx context.Context, audio []byte) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "pipe", "-f", "matroska", "-codec_whitelist", "opus", "-threads", "1", "-i", "pipe:0", "-map", "0:a:0", "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1")
	var pcm pcmProbe
	cmd.Stdin, cmd.Stdout = bytes.NewReader(audio), &pcm
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return false, ctx.Err()
		}
		var invalid *exec.ExitError
		if errors.As(err, &invalid) {
			return false, errInvalidAudio
		}
		return false, ErrGroqUpstream
	}
	if !pcm.hasSamples {
		return false, errInvalidAudio
	}
	return !pcm.hasSignal, nil
}

var errInvalidAudio = errors.New("invalid audio")

func (g *Groq) Transcribe(ctx context.Context, audio []byte) (string, error) {
	silent, err := checkDigitalSilence(ctx, audio)
	if err != nil || silent {
		return "", err
	}
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	file, err := writer.CreateFormFile("file", "turn.webm")
	if err != nil {
		return "", fmt.Errorf("create audio form: %w", err)
	}
	if _, err := file.Write(audio); err != nil {
		return "", fmt.Errorf("write audio form: %w", err)
	}
	if err := writer.WriteField("model", transcriptionModel); err != nil {
		return "", fmt.Errorf("write model form: %w", err)
	}
	if err := writer.WriteField("response_format", "verbose_json"); err != nil {
		return "", fmt.Errorf("write response format: %w", err)
	}
	if err := writer.Close(); err != nil {
		return "", fmt.Errorf("close audio form: %w", err)
	}

	req, cancel, err := g.newRequest(ctx, http.MethodPost, "/audio/transcriptions", &body)
	if err != nil {
		return "", err
	}
	defer cancel()
	req.Header.Set("Content-Type", writer.FormDataContentType())
	var response struct {
		Text     *string `json:"text"`
		Segments []struct {
			NoSpeechProb *float64 `json:"no_speech_prob"`
		} `json:"segments"`
	}
	if err := g.doJSON(req, &response); err != nil {
		return "", err
	}
	if response.Text == nil {
		return "", ErrGroqResponse
	}
	// Never discard a turn just because of its wording. Require acoustic
	// evidence of silence in every segment before suppressing nonempty text.
	const noSpeechThreshold = 0.6
	for _, segment := range response.Segments {
		if segment.NoSpeechProb == nil || *segment.NoSpeechProb < noSpeechThreshold {
			return strings.TrimSpace(*response.Text), nil
		}
	}
	if len(response.Segments) > 0 {
		return "", nil
	}
	return strings.TrimSpace(*response.Text), nil
}

type chatMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

func (g *Groq) Reply(ctx context.Context, history []DialogueMessage, transcript string) (string, error) {
	return g.ReplyWithSettings(ctx, history, transcript, ConversationSettings{})
}

func conversationPrompt(settings ConversationSettings) string {
	prompt := "You are a friendly conversational English practice partner. Continue the conversation naturally in English. Do not correct or explain the user's English; reply briefly with a conversational question or comment."
	switch settings.Partner {
	case "barista":
		prompt = "You are an English-speaking barista named Alex. Treat the dialogue as a natural conversation with a customer at a cafe. Take orders, discuss drinks and food, and ask questions as a barista would. Do not correct the user's English during the conversation."
	case "teacher":
		prompt = "You are an English conversation teacher named Emma. Guide the practice naturally, offer roleplay or invite the learner to practise a relevant phrase. Do not correct or evaluate their English during the conversation."
	}
	switch settings.Level {
	case "simple":
		prompt += " Use short sentences, everyday vocabulary and simple grammar, suitable for a beginner."
	case "advanced":
		prompt += " Use natural, varied vocabulary and more complex sentence structures for an advanced learner, staying on the same topic."
	}
	return prompt
}

func (g *Groq) ReplyWithSettings(ctx context.Context, history []DialogueMessage, transcript string, settings ConversationSettings) (string, error) {
	messages := []chatMessage{{Role: "system", Content: conversationPrompt(settings)}}
	for _, message := range history {
		role := message.Role
		if role == "buddy" {
			role = "assistant"
		}
		messages = append(messages, chatMessage{Role: role, Content: message.Text})
	}
	messages = append(messages, chatMessage{Role: "user", Content: transcript})
	return g.complete(ctx, messages, false)
}

func (g *Groq) complete(ctx context.Context, messages []chatMessage, jsonMode bool) (string, error) {
	payload := struct {
		Model          string            `json:"model"`
		Messages       []chatMessage     `json:"messages"`
		ResponseFormat map[string]string `json:"response_format,omitempty"`
	}{Model: chatModel, Messages: messages}
	if jsonMode {
		payload.ResponseFormat = map[string]string{"type": "json_object"}
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return "", fmt.Errorf("encode chat request: %w", err)
	}
	req, cancel, err := g.newRequest(ctx, http.MethodPost, "/chat/completions", bytes.NewReader(encoded))
	if err != nil {
		return "", err
	}
	defer cancel()
	req.Header.Set("Content-Type", "application/json")
	var response struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := g.doJSON(req, &response); err != nil {
		return "", err
	}
	if len(response.Choices) == 0 || strings.TrimSpace(response.Choices[0].Message.Content) == "" {
		return "", ErrGroqResponse
	}
	return response.Choices[0].Message.Content, nil
}

func (g *Groq) newRequest(ctx context.Context, method, path string, body io.Reader) (*http.Request, context.CancelFunc, error) {
	base, err := url.Parse(g.baseURL)
	if err != nil {
		return nil, nil, ErrGroqUpstream
	}
	base.Path = strings.TrimRight(base.Path, "/") + path
	requestCtx := ctx
	cancel := func() {}
	if g.deadline > 0 {
		requestCtx, cancel = context.WithTimeout(ctx, g.deadline)
	}
	req, err := http.NewRequestWithContext(requestCtx, method, base.String(), body)
	if err != nil {
		cancel()
		return nil, nil, ErrGroqUpstream
	}
	req.Header.Set("Authorization", "Bearer "+g.apiKey)
	return req, cancel, nil
}

func (g *Groq) doJSON(req *http.Request, target any) error {
	client := g.client
	if client == nil {
		client = http.DefaultClient
	}
	response, err := client.Do(req)
	if err != nil {
		if errors.Is(req.Context().Err(), context.DeadlineExceeded) {
			return context.DeadlineExceeded
		}
		return ErrGroqUpstream
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusTooManyRequests {
		io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
		return ErrGroqRateLimit
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
		return ErrGroqUpstream
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(target); err != nil {
		if errors.Is(req.Context().Err(), context.DeadlineExceeded) {
			return context.DeadlineExceeded
		}
		return ErrGroqResponse
	}
	if errors.Is(req.Context().Err(), context.DeadlineExceeded) {
		return context.DeadlineExceeded
	}
	return nil
}
