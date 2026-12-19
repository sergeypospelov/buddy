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

type groqChatMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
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
	return g.ReplyWithOptions(ctx, history, transcript, turnOptions{})
}

func (g *Groq) ReplyWithOptions(ctx context.Context, history []DialogueMessage, transcript string, options turnOptions) (string, error) {
	persona := "You are a friendly conversational English practice partner. Continue the conversation naturally in English. Do not correct or explain the user's English; reply briefly with a conversational question or comment."
	switch options.Character {
	case "barista":
		persona = "You are Alex, a friendly barista helping the user practice ordering coffee in English. Stay in the coffee shop roleplay and ask natural follow-up questions."
	case "teacher":
		persona = "You are Sam, a patient English teacher. Practice conversation without interrupting to correct. Ask useful follow-up questions and keep the dialogue natural."
	}
	if options.Difficulty == "advanced" {
		persona += " Use varied vocabulary and more complex but natural sentence structures, while staying on the same topic."
	} else {
		persona += " Use everyday vocabulary and short, clear sentences."
	}
	if topic := strings.TrimSpace(options.Topic); topic != "" {
		persona += " A suggested warm-up topic is: " + topic + ". Follow it if relevant, but respond naturally to what the user actually says."
	}
	messages := []groqChatMessage{{Role: "system", Content: persona}}
	for _, message := range history {
		role := message.Role
		if role == "buddy" {
			role = "assistant"
		}
		messages = append(messages, groqChatMessage{Role: role, Content: message.Text})
	}
	messages = append(messages, groqChatMessage{Role: "user", Content: transcript})
	return g.chat(ctx, messages)
}

func (g *Groq) Review(ctx context.Context, history []DialogueMessage) (ConversationReview, error) {
	conversation, _ := json.Marshal(history)
	prompt := `Review this English practice conversation. Analyze only the user's messages. Return only valid JSON with this shape: {"highlightQuote":"exact successful user quote or empty","highlightNote":"why it worked or empty","findings":[{"category":"grammar|tense|vocabulary|coherence|other","quote":"exact substring from a user message","correction":"natural correction","explanation":"brief explanation"}],"criteria":{"grammar":{"score":"1-5 or empty","example":"exact quote or empty","explanation":"brief","insufficient":false},"tense":{"score":"1-5 or empty","example":"exact quote or empty","explanation":"brief","insufficient":false},"vocabulary":{"score":"1-5 or empty","example":"exact quote or empty","explanation":"brief","insufficient":false},"coherence":{"score":"1-5 or empty","example":"exact quote or empty","explanation":"brief","insufficient":false}}}. Be encouraging. Do not invent mistakes: findings must contain a verbatim user quote, and an empty findings array is correct when no error is clear. Use insufficient=true and an empty score where there is not enough evidence. Do not treat uncertain speech recognition as a pronunciation error.\nConversation JSON: ` + string(conversation)
	content, err := g.chat(ctx, []groqChatMessage{{Role: "system", Content: "You are a careful English tutor. Follow the requested JSON schema exactly."}, {Role: "user", Content: prompt}})
	if err != nil {
		return ConversationReview{}, err
	}
	content = strings.TrimSpace(strings.TrimPrefix(strings.TrimSuffix(content, "```"), "```json"))
	var result ConversationReview
	if err := json.Unmarshal([]byte(content), &result); err != nil {
		return ConversationReview{}, ErrGroqResponse
	}
	if result.Findings == nil {
		result.Findings = []ReviewFinding{}
	}
	return result, nil
}

func (g *Groq) Exercise(ctx context.Context, history []DialogueMessage, category, answer string) (string, error) {
	conversation, _ := json.Marshal(history)
	prompt := "The learner is practicing this specific difficulty: " + category + ". Prior conversation: " + string(conversation) + "\nTheir exercise answer is: " + answer + "\nGive concise feedback focused only on that difficulty. Say what worked, offer a correction if needed, then give one new retry prompt on the same difficulty. Do not claim an error unless the answer supports it."
	return g.chat(ctx, []groqChatMessage{{Role: "system", Content: "You are a supportive English practice coach."}, {Role: "user", Content: prompt}})
}

func (g *Groq) chat(ctx context.Context, messages []groqChatMessage) (string, error) {
	payload := struct {
		Model    string            `json:"model"`
		Messages []groqChatMessage `json:"messages"`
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
