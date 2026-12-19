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
	speechModel        = "canopylabs/orpheus-v1-english"
	speechVoice        = "daniel"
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

func (g *Groq) chat(ctx context.Context, messages []chatMessage) (string, error) {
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

func (g *Groq) Reply(ctx context.Context, history []DialogueMessage, transcript string) (string, error) {
	return g.ReplyWithOptions(ctx, history, transcript, replyOptions{Difficulty: difficultySimple, Character: characterTeacher})
}

func (g *Groq) ReplyWithDifficulty(ctx context.Context, history []DialogueMessage, transcript, difficulty string) (string, error) {
	return g.ReplyWithOptions(ctx, history, transcript, replyOptions{Difficulty: difficulty, Character: characterTeacher})
}

func replySystemPrompt(options replyOptions) string {
	systemPrompt := "You are Emma, a friendly English teacher and conversation practice partner. Help the learner practise English and offer to work on useful phrases. Continue the conversation naturally in English. Do not correct or explain the user's English during the conversation."
	if options.Character == characterBarista {
		systemPrompt = "You are Marco, a friendly barista at Buddy Café. Stay in character as a barista serving a customer: take orders, suggest drinks, and ask about preferences. Continue the conversation naturally in English. Do not correct or explain the user's English during the conversation."
	}
	if options.Difficulty == difficultyComplex {
		systemPrompt += " Use rich, varied vocabulary and natural, more complex sentences on the same topic; reply with a thoughtful conversational question or comment."
	} else {
		systemPrompt += " Reply briefly in short sentences using everyday vocabulary with a simple conversational question or comment."
	}
	return systemPrompt
}

func (g *Groq) ReplyWithOptions(ctx context.Context, history []DialogueMessage, transcript string, options replyOptions) (string, error) {
	messages := []chatMessage{{Role: "system", Content: replySystemPrompt(options)}}
	for _, message := range history {
		role := message.Role
		if role == "buddy" {
			role = "assistant"
		}
		messages = append(messages, chatMessage{Role: role, Content: message.Text})
	}
	messages = append(messages, chatMessage{Role: "user", Content: transcript})
	return g.chat(ctx, messages)
}

func (g *Groq) Speak(ctx context.Context, text string) ([]byte, error) {
	payload := struct {
		Model          string `json:"model"`
		Input          string `json:"input"`
		Voice          string `json:"voice"`
		ResponseFormat string `json:"response_format"`
	}{speechModel, text, speechVoice, "wav"}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("encode speech request: %w", err)
	}
	req, cancel, err := g.newRequest(ctx, http.MethodPost, "/audio/speech", bytes.NewReader(encoded))
	if err != nil {
		return nil, err
	}
	defer cancel()
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "audio/wav")
	return g.doAudio(req)
}

func (g *Groq) doAudio(req *http.Request) ([]byte, error) {
	client := g.client
	if client == nil {
		client = http.DefaultClient
	}
	response, err := client.Do(req)
	if err != nil {
		if errors.Is(req.Context().Err(), context.DeadlineExceeded) {
			return nil, context.DeadlineExceeded
		}
		return nil, ErrGroqUpstream
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusTooManyRequests {
		io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
		return nil, ErrGroqRateLimit
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
		return nil, ErrGroqUpstream
	}
	audio, err := io.ReadAll(io.LimitReader(response.Body, maxSpeechAudio+1))
	if err != nil {
		if errors.Is(req.Context().Err(), context.DeadlineExceeded) {
			return nil, context.DeadlineExceeded
		}
		return nil, ErrGroqUpstream
	}
	if len(audio) == 0 || len(audio) > maxSpeechAudio {
		return nil, ErrGroqResponse
	}
	if errors.Is(req.Context().Err(), context.DeadlineExceeded) {
		return nil, context.DeadlineExceeded
	}
	return audio, nil
}

func (g *Groq) SuggestTopic(ctx context.Context, exclude []string) (string, error) {
	messages := []chatMessage{
		{Role: "system", Content: "You are Buddy, a friendly English conversation practice partner. Suggest exactly one short warm-up question in English for an empty conversation. Return only the question, without numbering, quotes, or explanation. Never repeat a question from the excluded list."},
		{Role: "user", Content: "Suggest a warm-up question."},
	}
	if len(exclude) > 0 {
		encoded, err := json.Marshal(exclude)
		if err != nil {
			return "", fmt.Errorf("encode excluded topics: %w", err)
		}
		messages[1].Content = "Suggest a warm-up question different from these excluded questions: " + string(encoded)
	}
	reply, err := g.chat(ctx, messages)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(reply), nil
}

const reviewSystemPrompt = `You are Buddy, a friendly English conversation coach. Analyze the conversation and return ONLY a JSON object with this exact shape: {"summary": string, "strengths": [{"quote": string, "explanation": string}], "errors": [{"quote": string, "correction": string, "explanation": string}], "criteria": [{"id": "grammar"|"tense"|"vocabulary"|"coherence", "label": string, "score": integer 1-5 or null, "example": string, "explanation": string}]}. Always include all four criteria with ids grammar, tense, vocabulary, coherence.
Rules:
- Analyze only the user's messages; ignore Buddy's messages.
- Every quote must be copied verbatim from one of the user's messages.
- In strengths, point out a successful phrase from the user's messages and explain in Russian what worked well.
- In errors, show the original quote, an English correction, and explain the mistake in Russian.
- If there are no errors, return an empty errors array and never invent an error or example.
- For criteria, every scored criterion (1-5) needs a verbatim example from the user's messages and a Russian explanation. If data is insufficient, set score to null and omit or leave example/explanation empty.
- Never invent an example or a numeric score without evidence in the user's messages.
- Return only valid JSON without markdown or extra text.`

func reviewUserPrompt(history []DialogueMessage) string {
	var builder strings.Builder
	builder.WriteString("Conversation:\n")
	for _, message := range history {
		role := "User"
		if message.Role == "buddy" {
			role = "Buddy"
		}
		builder.WriteString(role)
		builder.WriteString(": ")
		builder.WriteString(message.Text)
		builder.WriteString("\n")
	}
	return strings.TrimSpace(builder.String())
}

func stripJSONFence(content string) string {
	trimmed := strings.TrimSpace(content)
	if !strings.HasPrefix(trimmed, "```") {
		return trimmed
	}
	lines := strings.Split(trimmed, "\n")
	if len(lines) < 2 {
		return trimmed
	}
	lines = lines[1:]
	if last := len(lines) - 1; strings.HasPrefix(strings.TrimSpace(lines[last]), "```") {
		lines = lines[:last]
	}
	return strings.TrimSpace(strings.Join(lines, "\n"))
}

func parseReviewContent(content string, history []DialogueMessage) (ReviewResult, error) {
	var raw ReviewResult
	if err := json.Unmarshal([]byte(stripJSONFence(content)), &raw); err != nil {
		return ReviewResult{}, ErrGroqResponse
	}
	result := normalizeReviewResult(raw, history)
	if result.Summary == "" || len(result.Summary) > maxReviewSummary {
		return ReviewResult{}, ErrGroqResponse
	}
	strengths := make([]ReviewStrength, 0, len(result.Strengths))
	for _, item := range result.Strengths {
		if quoteAppearsInUserMessages(history, item.Quote) {
			strengths = append(strengths, item)
		}
	}
	result.Strengths = strengths
	errorsList := make([]ReviewError, 0, len(result.Errors))
	for _, item := range result.Errors {
		if quoteAppearsInUserMessages(history, item.Quote) {
			errorsList = append(errorsList, item)
		}
	}
	result.Errors = errorsList
	return result, nil
}

func (g *Groq) Review(ctx context.Context, history []DialogueMessage) (ReviewResult, error) {
	messages := []chatMessage{
		{Role: "system", Content: reviewSystemPrompt},
		{Role: "user", Content: reviewUserPrompt(history)},
	}
	content, err := g.chat(ctx, messages)
	if err != nil {
		return ReviewResult{}, err
	}
	return parseReviewContent(content, history)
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
