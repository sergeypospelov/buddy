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

func (g *Groq) Reply(ctx context.Context, history []DialogueMessage, transcript string) (string, error) {
	type chatMessage struct {
		Role    string `json:"role"`
		Content string `json:"content"`
	}
	messages := []chatMessage{{Role: "system", Content: buildSystemPrompt(turnOptionsFromContext(ctx))}}
	for _, message := range history {
		role := message.Role
		if role == "buddy" {
			role = "assistant"
		}
		messages = append(messages, chatMessage{Role: role, Content: message.Text})
	}
	messages = append(messages, chatMessage{Role: "user", Content: transcript})
	payload := struct {
		Model    string        `json:"model"`
		Messages []chatMessage `json:"messages"`
	}{chatModel, messages}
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

func (g *Groq) Review(ctx context.Context, history []DialogueMessage) (ReviewResponse, error) {
	type chatMessage struct {
		Role    string `json:"role"`
		Content string `json:"content"`
	}
	historyJSON, err := json.Marshal(history)
	if err != nil {
		return ReviewResponse{}, fmt.Errorf("encode review history: %w", err)
	}
	systemPrompt := `You are an English speaking coach reviewing a finished practice dialogue.
Respond ONLY with valid JSON matching this schema (all explanations in Russian, quotes and corrections in English):
{
  "strength": {"quote": "exact quote from user", "explanation": "what went well in Russian"},
  "issues": [{"quote": "exact quote from user", "correction": "corrected English phrase", "explanation": "explanation in Russian"}],
  "criteria": [
    {"id": "grammar", "label": "Грамматика", "score": 1..5 or null, "status": "scored" or "insufficient_data", "example": "quote from user or empty", "explanation": "explanation in Russian"},
    {"id": "tense_consistency", "label": "Согласованность времён", "score": 1..5 or null, "status": "scored" or "insufficient_data", "example": "quote from user or empty", "explanation": "explanation in Russian"},
    {"id": "vocabulary", "label": "Словарный запас", "score": 1..5 or null, "status": "scored" or "insufficient_data", "example": "quote from user or empty", "explanation": "explanation in Russian"},
    {"id": "coherence", "label": "Связность речи", "score": 1..5 or null, "status": "scored" or "insufficient_data", "example": "quote from user or empty", "explanation": "explanation in Russian"}
  ]
}
If the user made no clear errors, return "issues": [] and do not invent examples.
If there is not enough evidence in the user's messages for a criterion, set "status": "insufficient_data", "score": null, and "example": "".`

	messages := []chatMessage{
		{Role: "system", Content: systemPrompt},
		{Role: "user", Content: string(historyJSON)},
	}
	payload := struct {
		Model    string        `json:"model"`
		Messages []chatMessage `json:"messages"`
	}{chatModel, messages}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return ReviewResponse{}, fmt.Errorf("encode review request: %w", err)
	}
	req, cancel, err := g.newRequest(ctx, http.MethodPost, "/chat/completions", bytes.NewReader(encoded))
	if err != nil {
		return ReviewResponse{}, err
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
		return ReviewResponse{}, err
	}
	if len(response.Choices) == 0 || strings.TrimSpace(response.Choices[0].Message.Content) == "" {
		return ReviewResponse{}, ErrGroqResponse
	}
	content := strings.TrimSpace(response.Choices[0].Message.Content)
	content = strings.TrimPrefix(content, "```json")
	content = strings.TrimPrefix(content, "```")
	content = strings.TrimSuffix(content, "```")
	content = strings.TrimSpace(content)
	var parsed ReviewResponse
	if err := json.Unmarshal([]byte(content), &parsed); err != nil {
		return ReviewResponse{}, ErrGroqResponse
	}
	return parsed, nil
}

func (g *Groq) Exercise(ctx context.Context, issue ReviewIssue, answer string) (ExerciseResponse, error) {
	type chatMessage struct {
		Role    string `json:"role"`
		Content string `json:"content"`
	}
	issueJSON, err := json.Marshal(struct {
		Issue  ReviewIssue `json:"issue"`
		Answer string      `json:"answer"`
	}{issue, answer})
	if err != nil {
		return ExerciseResponse{}, fmt.Errorf("encode exercise payload: %w", err)
	}
	systemPrompt := `You are an English speaking coach creating a focused micro-exercise for a single mistake.
Respond ONLY with valid JSON:
{"prompt": "short English prompt targeting this exact difficulty", "feedback": "Russian feedback on the user's answer (empty string if answer is empty)"}
For example, for a past tense error, ask the user to talk briefly about what they did yesterday.
If answer is non-empty, explain specifically whether the user avoided the noted difficulty and give one brief tip.`

	payload := struct {
		Model    string        `json:"model"`
		Messages []chatMessage `json:"messages"`
	}{
		chatModel,
		[]chatMessage{
			{Role: "system", Content: systemPrompt},
			{Role: "user", Content: string(issueJSON)},
		},
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return ExerciseResponse{}, fmt.Errorf("encode exercise request: %w", err)
	}
	req, cancel, err := g.newRequest(ctx, http.MethodPost, "/chat/completions", bytes.NewReader(encoded))
	if err != nil {
		return ExerciseResponse{}, err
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
		return ExerciseResponse{}, err
	}
	if len(response.Choices) == 0 || strings.TrimSpace(response.Choices[0].Message.Content) == "" {
		return ExerciseResponse{}, ErrGroqResponse
	}
	content := strings.TrimSpace(response.Choices[0].Message.Content)
	content = strings.TrimPrefix(content, "```json")
	content = strings.TrimPrefix(content, "```")
	content = strings.TrimSuffix(content, "```")
	content = strings.TrimSpace(content)
	var parsed ExerciseResponse
	if err := json.Unmarshal([]byte(content), &parsed); err != nil {
		return ExerciseResponse{}, ErrGroqResponse
	}
	return parsed, nil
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
