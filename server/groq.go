package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime/multipart"
	"net/http"
	"net/url"
	"os/exec"
	"strings"
	"time"
)

const (
	groqBaseURL                = "https://api.groq.com/openai/v1"
	transcriptionModel         = "whisper-large-v3-turbo"
	fallbackTranscriptionModel = "whisper-large-v3"
	chatModel                  = "openai/gpt-oss-20b"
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

type WordTiming struct {
	Word     string `json:"word"`
	StartMs  int    `json:"startMs"`
	EndMs    int    `json:"endMs"`
	Reliable bool   `json:"reliable"`
}

type Transcription struct {
	Text      string       `json:"text"`
	Words     []WordTiming `json:"words"`
	Uncertain bool         `json:"uncertain"`
}

type SpeechComplexity string

const (
	SpeechSimple  SpeechComplexity = "simple"
	SpeechComplex SpeechComplexity = "complex"
)

func parseComplexity(value string) (SpeechComplexity, bool) {
	switch SpeechComplexity(value) {
	case "", SpeechSimple:
		return SpeechSimple, true
	case SpeechComplex:
		return SpeechComplex, true
	default:
		return "", false
	}
}

type Character string

const (
	CharacterBuddy   Character = "buddy"
	CharacterBarista Character = "barista"
	CharacterTeacher Character = "teacher"
)

func parseCharacter(value string) (Character, bool) {
	switch Character(value) {
	case "", CharacterBuddy:
		return CharacterBuddy, true
	case CharacterBarista:
		return CharacterBarista, true
	case CharacterTeacher:
		return CharacterTeacher, true
	default:
		return "", false
	}
}

func characterPrompt(character Character) string {
	switch character {
	case CharacterBarista:
		return "You are a friendly barista in a cosy coffee shop. Stay in character: greet the customer, take their order, suggest drinks and ask follow-up questions about their coffee. Continue the conversation naturally in English and do not correct or explain the user's English."
	case CharacterTeacher:
		return "You are a friendly English teacher helping the user practise spoken English. Do not interrupt the conversation to correct the user; instead, suggest a useful phrase for the topic and invite the user to practise it in a short exchange. Continue in English."
	default:
		return "You are Buddy, a friendly conversational English practice partner. Your name is Buddy; if the user asks your name, say that your name is Buddy. Never call yourself Chat. Continue the conversation naturally in English. Do not correct or explain the user's English; reply briefly with a conversational question or comment."
	}
}

func replyPrompt(character Character, complexity SpeechComplexity) string {
	style := "Use simple everyday vocabulary and short sentences."
	if complexity == SpeechComplex {
		style = "Use rich, varied vocabulary and more elaborate sentences while staying on the user's topic."
	}
	return characterPrompt(character) + " " + style
}

type ReviewPraise struct {
	Quote       string `json:"quote"`
	Explanation string `json:"explanation"`
}

type ReviewMistake struct {
	Quote       string `json:"quote"`
	Word        string `json:"word"`
	Correction  string `json:"correction"`
	Explanation string `json:"explanation"`
}

type Review struct {
	Praise   ReviewPraise    `json:"praise"`
	Mistakes []ReviewMistake `json:"mistakes"`
}

const reviewPrompt = `You are an English teacher reviewing the user's latest message in their spoken English practice conversation. Evaluate only that latest user message, not the assistant's messages or earlier user messages. Reply with JSON only, without markdown, in the shape {"praise":{"quote":"...","explanation":"..."},"mistakes":[{"quote":"...","word":"...","correction":"...","explanation":"..."}]}. "praise" must quote a successful phrase exactly from the latest user message and explain in Russian what worked well. For each real error quote the user's original wording exactly, put in "word" the exact word from the latest user message that is wrong, give a corrected version and explain the mistake in Russian. Check grammar, word choice and naturalness; pay special attention to question words: use "who" for people and "what" for things. For example, "What is your favorite football player?" has an error in "What" and should be corrected to "Who". Only list genuine errors; if there are no errors, return an empty mistakes array. Never invent quotes or errors.`

func parseReviewContent(content string) (Review, error) {
	content = strings.TrimSpace(content)
	if strings.HasPrefix(content, "```") {
		if newline := strings.Index(content, "\n"); newline >= 0 {
			content = content[newline+1:]
		}
		content = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(content), "```"))
	}
	start, end := strings.Index(content, "{"), strings.LastIndex(content, "}")
	if start < 0 || end < start {
		return Review{}, ErrGroqResponse
	}
	var review Review
	if json.Unmarshal([]byte(content[start:end+1]), &review) != nil {
		return Review{}, ErrGroqResponse
	}
	return normalizeReview(review)
}

func normalizeReview(review Review) (Review, error) {
	review.Praise.Quote = strings.TrimSpace(review.Praise.Quote)
	review.Praise.Explanation = strings.TrimSpace(review.Praise.Explanation)
	if review.Praise.Quote == "" || review.Praise.Explanation == "" {
		return Review{}, ErrGroqResponse
	}
	if review.Mistakes == nil {
		review.Mistakes = []ReviewMistake{}
	}
	for i := range review.Mistakes {
		mistake := &review.Mistakes[i]
		mistake.Quote = strings.TrimSpace(mistake.Quote)
		mistake.Word = strings.TrimSpace(mistake.Word)
		mistake.Correction = strings.TrimSpace(mistake.Correction)
		mistake.Explanation = strings.TrimSpace(mistake.Explanation)
		if mistake.Quote == "" || mistake.Word == "" || mistake.Correction == "" || mistake.Explanation == "" {
			return Review{}, ErrGroqResponse
		}
	}
	return review, nil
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

func (g *Groq) Transcribe(ctx context.Context, audio []byte) (Transcription, error) {
	silent, err := checkDigitalSilence(ctx, audio)
	if err != nil || silent {
		return Transcription{}, err
	}
	transcription, err := g.transcribeWithModel(ctx, audio, transcriptionModel)
	if errors.Is(err, ErrGroqRateLimit) {
		transcription, err = g.transcribeWithModel(ctx, audio, fallbackTranscriptionModel)
	}
	return transcription, err
}

func (g *Groq) transcribeWithModel(ctx context.Context, audio []byte, model string) (Transcription, error) {
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	file, err := writer.CreateFormFile("file", "turn.webm")
	if err != nil {
		return Transcription{}, fmt.Errorf("create audio form: %w", err)
	}
	if _, err := file.Write(audio); err != nil {
		return Transcription{}, fmt.Errorf("write audio form: %w", err)
	}
	if err := writer.WriteField("model", model); err != nil {
		return Transcription{}, fmt.Errorf("write model form: %w", err)
	}
	if err := writer.WriteField("response_format", "verbose_json"); err != nil {
		return Transcription{}, fmt.Errorf("write response format: %w", err)
	}
	if err := writer.WriteField("timestamp_granularities[]", "word"); err != nil {
		return Transcription{}, fmt.Errorf("write word granularity: %w", err)
	}
	if err := writer.WriteField("timestamp_granularities[]", "segment"); err != nil {
		return Transcription{}, fmt.Errorf("write segment granularity: %w", err)
	}
	if err := writer.Close(); err != nil {
		return Transcription{}, fmt.Errorf("close audio form: %w", err)
	}

	req, cancel, err := g.newRequest(ctx, http.MethodPost, "/audio/transcriptions", &body)
	if err != nil {
		return Transcription{}, err
	}
	defer cancel()
	req.Header.Set("Content-Type", writer.FormDataContentType())
	var response struct {
		Text     *string  `json:"text"`
		Duration *float64 `json:"duration"`
		Words    []struct {
			Word  string   `json:"word"`
			Start *float64 `json:"start"`
			End   *float64 `json:"end"`
		} `json:"words"`
		Segments []struct {
			NoSpeechProb *float64 `json:"no_speech_prob"`
			AvgLogProb   *float64 `json:"avg_logprob"`
		} `json:"segments"`
	}
	if err := g.doJSON(req, &response); err != nil {
		return Transcription{}, err
	}
	if response.Text == nil {
		return Transcription{}, ErrGroqResponse
	}
	// Never discard a turn just because of its wording. Require acoustic
	// evidence of silence in every segment before suppressing nonempty text.
	const noSpeechThreshold = 0.6
	const uncertainLogProb = -1.0
	const uncertainNoSpeechProb = 0.5
	uncertain := false
	for _, segment := range response.Segments {
		if segment.AvgLogProb != nil && *segment.AvgLogProb < uncertainLogProb {
			uncertain = true
		}
		if segment.NoSpeechProb != nil && *segment.NoSpeechProb >= uncertainNoSpeechProb {
			uncertain = true
		}
		if segment.NoSpeechProb == nil || *segment.NoSpeechProb < noSpeechThreshold {
			return buildTranscription(strings.TrimSpace(*response.Text), response.Duration, response.Words, uncertain), nil
		}
	}
	if len(response.Segments) > 0 {
		return Transcription{}, nil
	}
	return buildTranscription(strings.TrimSpace(*response.Text), response.Duration, response.Words, uncertain), nil
}

func buildTranscription(text string, duration *float64, words []struct {
	Word  string   `json:"word"`
	Start *float64 `json:"start"`
	End   *float64 `json:"end"`
}, uncertain bool) Transcription {
	result := Transcription{Text: text, Words: []WordTiming{}, Uncertain: uncertain}
	var previousStart float64
	havePrevious := false
	for _, word := range words {
		timing := WordTiming{Word: strings.TrimSpace(word.Word)}
		reliable := word.Start != nil && word.End != nil && timing.Word != ""
		if reliable {
			start, end := *word.Start, *word.End
			timing.StartMs = int(math.Round(start * 1000))
			timing.EndMs = int(math.Round(end * 1000))
			reliable = start >= 0 && end > start && end-start >= 0.02 && end-start <= 5 &&
				(!havePrevious || start >= previousStart-0.05)
			if duration != nil {
				reliable = reliable && end <= *duration+0.75
			}
			previousStart = start
			havePrevious = true
		}
		timing.Reliable = reliable
		result.Words = append(result.Words, timing)
	}
	return result
}

func (g *Groq) Reply(ctx context.Context, history []DialogueMessage, transcript string, complexity SpeechComplexity, character Character) (string, error) {
	type chatMessage struct {
		Role    string `json:"role"`
		Content string `json:"content"`
	}
	messages := []chatMessage{{Role: "system", Content: replyPrompt(character, complexity)}}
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

func (g *Groq) Review(ctx context.Context, history []DialogueMessage) (Review, error) {
	type chatMessage struct {
		Role    string `json:"role"`
		Content string `json:"content"`
	}
	latestUser := ""
	for i := len(history) - 1; i >= 0; i-- {
		if history[i].Role == "user" {
			latestUser = history[i].Text
			break
		}
	}
	if latestUser == "" {
		return Review{}, ErrGroqResponse
	}
	messages := []chatMessage{
		{Role: "system", Content: reviewPrompt},
		{Role: "user", Content: latestUser},
	}
	payload := struct {
		Model               string        `json:"model"`
		Messages            []chatMessage `json:"messages"`
		ReasoningEffort     string        `json:"reasoning_effort"`
		MaxCompletionTokens int           `json:"max_completion_tokens"`
		ResponseFormat      struct {
			Type string `json:"type"`
		} `json:"response_format"`
	}{Model: chatModel, Messages: messages, ReasoningEffort: "low", MaxCompletionTokens: 2048}
	payload.ResponseFormat.Type = "json_object"
	encoded, err := json.Marshal(payload)
	if err != nil {
		return Review{}, fmt.Errorf("encode review request: %w", err)
	}
	req, cancel, err := g.newRequest(ctx, http.MethodPost, "/chat/completions", bytes.NewReader(encoded))
	if err != nil {
		return Review{}, err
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
		return Review{}, err
	}
	if len(response.Choices) == 0 {
		return Review{}, ErrGroqResponse
	}
	return parseReviewContent(response.Choices[0].Message.Content)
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
