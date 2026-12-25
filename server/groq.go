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

func (g *Groq) Reply(ctx context.Context, history []DialogueMessage, transcript string, opts ReplyOptions) (string, error) {
	type chatMessage struct {
		Role    string `json:"role"`
		Content string `json:"content"`
	}
	var systemPrompt string
	switch opts.Character {
	case "barista":
		systemPrompt = "You are Emma, a friendly barista at a local coffee shop. You take orders, talk about coffee, and keep the conversation warm and natural. Do not correct or explain the user's English."
	case "teacher":
		systemPrompt = "You are Professor Collins, an encouraging English teacher. You help students practise by guiding the conversation naturally. Do not correct or explain the user's English during the conversation."
	default:
		systemPrompt = "You are a friendly conversational English practice partner. Continue the conversation naturally in English. Do not correct or explain the user's English; reply briefly with a conversational question or comment."
	}
	switch opts.Level {
	case "simple":
		systemPrompt += " Reply with short, simple sentences using everyday vocabulary."
	case "complex":
		systemPrompt += " Reply with varied vocabulary and more complex sentence structures."
	}
	messages := []chatMessage{{Role: "system", Content: systemPrompt}}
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
func (g *Groq) doChat(ctx context.Context, system, userMsg string) (string, error) {
	type chatMessage struct {
		Role    string `json:"role"`
		Content string `json:"content"`
	}
	messages := []chatMessage{
		{Role: "system", Content: system},
		{Role: "user", Content: userMsg},
	}
	payload := struct {
		Model    string        `json:"model"`
		Messages []chatMessage `json:"messages"`
		MaxTokens int          `json:"max_tokens,omitempty"`
	}{chatModel, messages, 2048}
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
	return strings.TrimSpace(response.Choices[0].Message.Content), nil
}

func (g *Groq) Review(ctx context.Context, messages []DialogueMessage) (ReviewResult, error) {
	var dialogue string
	for _, m := range messages {
		dialogue += m.Role + ": " + m.Text + "\n"
	}
	system := `You are an expert English teacher reviewing a conversation. Analyze the dialogue above according to the schema below and respond with ONLY valid JSON (no markdown, no extra text).

Schema:
{
  "good_phrases": [
    {"text": "...exact quote from the user...", "explanation": "...why it's good..."}
  ],
  "mistakes": [
    {"quote": "...exact quote from the user with the mistake...", "correction": "...corrected version...", "explanation": "...grammar rule or explanation..."}
  ],
  "scores": {
    "grammar": {"score": <int 1-5 or null>, "example": "...example from dialogue...", "explanation": "...brief explanation..."},
    "tenses": {"score": <int 1-5 or null>, "example": "...example from dialogue...", "explanation": "...brief explanation..."},
    "vocabulary": {"score": <int 1-5 or null>, "example": "...example from dialogue...", "explanation": "...brief explanation..."},
    "coherence": {"score": <int 1-5 or null>, "example": "...example from dialogue...", "explanation": "...brief explanation..."}
  }
}

Rules:
- good_phrases and mistakes are arrays; include at least one entry if applicable, or empty arrays [] if none.
- scores for each criterion: score is 1-5 (or null if insufficient data), example may be omitted if no example, explanation may be omitted.
- Focus on the user's speech, not the assistant's.`
	raw, err := g.doChat(ctx, system, dialogue)
	if err != nil {
		return ReviewResult{}, err
	}
	// Try to find JSON block in case LLM wraps it in markdown
	jsonStr := raw
	if idx := strings.Index(raw, "{"); idx >= 0 {
		jsonStr = raw[idx:]
	}
	if idx := strings.LastIndex(jsonStr, "}"); idx >= 0 {
		jsonStr = jsonStr[:idx+1]
	}
	var result ReviewResult
	if err := json.Unmarshal([]byte(jsonStr), &result); err != nil {
		return ReviewResult{}, fmt.Errorf("parse review result: %w (raw: %s)", err, raw)
	}
	return result, nil
}

func (g *Groq) StartExercise(ctx context.Context, mistake Mistake) (string, error) {
	system := `You are an English teacher. Based on the mistake below, create a short practice exercise (2-3 sentences) that helps the student practise the correct form. Write the prompt in Russian. Keep it brief and focused.`
	userMsg := fmt.Sprintf("Mistake: %q -> Correction: %q. Explanation: %s", mistake.Quote, mistake.Correction, mistake.Explanation)
	return g.doChat(ctx, system, userMsg)
}

func (g *Groq) CheckAnswer(ctx context.Context, mistake Mistake, userAnswer string) (string, bool, error) {
	system := `You are an English teacher. The student made this mistake and now attempts a corrected answer. Evaluate their answer and respond with ONLY valid JSON (no markdown, no extra text): {"feedback": "...explanation in Russian...", "can_retry": true/false}

can_retry should be true if the answer still contains the same mistake or needs more practice, false if the answer is good.`
	userMsg := fmt.Sprintf("Mistake: %q -> Correction: %q. Explanation: %s\n\nStudent's answer: %s", mistake.Quote, mistake.Correction, mistake.Explanation, userAnswer)
	raw, err := g.doChat(ctx, system, userMsg)
	if err != nil {
		return "", false, err
	}
	jsonStr := raw
	if idx := strings.Index(raw, "{"); idx >= 0 {
		jsonStr = raw[idx:]
	}
	if idx := strings.LastIndex(jsonStr, "}"); idx >= 0 {
		jsonStr = jsonStr[:idx+1]
	}
	var check struct {
		Feedback string `json:"feedback"`
		CanRetry bool   `json:"can_retry"`
	}
	if err := json.Unmarshal([]byte(jsonStr), &check); err != nil {
		return "", false, fmt.Errorf("parse check result: %w (raw: %s)", err, raw)
	}
	if check.Feedback == "" {
		check.Feedback = raw
	}
	return check.Feedback, check.CanRetry, nil
}
