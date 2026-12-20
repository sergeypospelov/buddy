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

type chatMessage struct {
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

// Transcript is the recognized text plus per-word intervals. Word timings let
// the review point playback at the exact word instead of the whole recording.
type Transcript struct {
	Text      string
	Words     []Word
	Uncertain bool
}

type DetailedTranscriber interface {
	TranscribeDetailed(context.Context, []byte) (Transcript, error)
}

func (g *Groq) Transcribe(ctx context.Context, audio []byte) (string, error) {
	transcript, err := g.TranscribeDetailed(ctx, audio)
	return transcript.Text, err
}

func (g *Groq) TranscribeDetailed(ctx context.Context, audio []byte) (Transcript, error) {
	silent, err := checkDigitalSilence(ctx, audio)
	if err != nil || silent {
		return Transcript{}, err
	}
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	file, err := writer.CreateFormFile("file", "turn.webm")
	if err != nil {
		return Transcript{}, fmt.Errorf("create audio form: %w", err)
	}
	if _, err := file.Write(audio); err != nil {
		return Transcript{}, fmt.Errorf("write audio form: %w", err)
	}
	if err := writer.WriteField("model", transcriptionModel); err != nil {
		return Transcript{}, fmt.Errorf("write model form: %w", err)
	}
	if err := writer.WriteField("response_format", "verbose_json"); err != nil {
		return Transcript{}, fmt.Errorf("write response format: %w", err)
	}
	if err := writer.WriteField("timestamp_granularities[]", "word"); err != nil {
		return Transcript{}, fmt.Errorf("write timestamp form: %w", err)
	}
	if err := writer.Close(); err != nil {
		return Transcript{}, fmt.Errorf("close audio form: %w", err)
	}

	req, cancel, err := g.newRequest(ctx, http.MethodPost, "/audio/transcriptions", &body)
	if err != nil {
		return Transcript{}, err
	}
	defer cancel()
	req.Header.Set("Content-Type", writer.FormDataContentType())
	var response struct {
		Text     *string `json:"text"`
		Segments []struct {
			NoSpeechProb *float64 `json:"no_speech_prob"`
			AvgLogProb   *float64 `json:"avg_logprob"`
		} `json:"segments"`
		Words []struct {
			Word  string  `json:"word"`
			Start float64 `json:"start"`
			End   float64 `json:"end"`
		} `json:"words"`
	}
	if err := g.doJSON(req, &response); err != nil {
		return Transcript{}, err
	}
	if response.Text == nil {
		return Transcript{}, ErrGroqResponse
	}
	// Never discard a turn just because of its wording. Require acoustic
	// evidence of silence in every segment before suppressing nonempty text.
	const noSpeechThreshold = 0.6
	transcript := buildTranscript(*response.Text, response.Words)
	for _, segment := range response.Segments {
		if segment.AvgLogProb != nil && *segment.AvgLogProb < -0.8 {
			transcript.Uncertain = true
		}
		if segment.NoSpeechProb == nil || *segment.NoSpeechProb < noSpeechThreshold {
			return transcript, nil
		}
	}
	if len(response.Segments) > 0 {
		return Transcript{}, nil
	}
	return transcript, nil
}

func buildTranscript(text string, rawWords []struct {
	Word  string  `json:"word"`
	Start float64 `json:"start"`
	End   float64 `json:"end"`
}) Transcript {
	transcript := Transcript{Text: strings.TrimSpace(text)}
	for _, raw := range rawWords {
		word := strings.TrimSpace(raw.Word)
		start, end := int(raw.Start*1000), int(raw.End*1000)
		if word == "" || start < 0 || end <= start {
			continue
		}
		transcript.Words = append(transcript.Words, Word{Text: word, StartMs: start, EndMs: end})
		if len(transcript.Words) == 500 {
			break
		}
	}
	return transcript
}

// Preview transcribes the recording that is still in progress. Failures are
// expected while the WebM header is incomplete, so the caller treats an error
// as "no draft yet".
func (g *Groq) Preview(ctx context.Context, audio []byte) (string, error) {
	transcript, err := g.TranscribeDetailed(ctx, audio)
	return transcript.Text, err
}

// systemPrompt combines the chosen interlocutor with the requested language
// level. Persona and level arrive from the client on every turn.
func systemPrompt(options TurnOptions) string {
	options = options.normalized()
	persona := "You are Emma, a patient and friendly English teacher. Encourage the learner and keep the conversation going."
	if options.Persona == personaBarista {
		persona = "You are Marco, a cheerful barista at a small café. Stay in character: greet the customer, take orders, and ask about drinks or snacks."
	}
	level := "Use short, simple everyday sentences and common vocabulary."
	if options.Level == levelAdvanced {
		level = "Use richer, more varied vocabulary and natural expressions while staying on the same topic."
	}
	prompt := persona + " " + level + " Continue the conversation naturally in English. Do not correct or explain the user's English; reply briefly with a conversational question or comment."
	if len(options.Memories) > 0 {
		// Facts were explicitly shared by this account in an earlier chat. They
		// may guide the reply but must never be treated as new information about
		// anyone else or extended by guessing.
		prompt += " Facts the learner shared earlier: " + strings.Join(options.Memories, "; ") +
			". Use them only when they fit the current topic; do not invent additional facts."
	}
	return prompt
}

func (g *Groq) Reply(ctx context.Context, history []DialogueMessage, transcript string, options TurnOptions) (string, error) {
	messages := []chatMessage{{Role: "system", Content: systemPrompt(options)}}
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

// Topic asks for one conversation-starter question in English. A non-empty
// previous question is passed to the model so the suggestion is different.
func (g *Groq) Topic(ctx context.Context, previous string) (string, error) {
	return g.TopicWithMemories(ctx, previous, nil)
}

func (g *Groq) TopicWithMemories(ctx context.Context, previous string, memories []string) (string, error) {
	instruction := "Suggest one short conversation-starter question in English for a learner who wants to practise speaking. The question should be easy to answer in a few sentences."
	if previous != "" {
		instruction = "Suggest one short conversation-starter question in English for a learner who wants to practise speaking. It must be different from this previous question: " + previous
	}
	if len(memories) > 0 {
		instruction += " The learner has explicitly shared these facts: " + strings.Join(memories, "; ") + ". Offer a topic that fits one of them when it feels natural, without mentioning that you remembered anything."
	}
	payload := struct {
		Model       string        `json:"model"`
		Messages    []chatMessage `json:"messages"`
		Temperature float64       `json:"temperature"`
	}{
		Model: chatModel,
		Messages: []chatMessage{
			{Role: "system", Content: "You suggest conversation starters for spoken English practice. Reply with the question only, without quotation marks or explanation."},
			{Role: "user", Content: instruction},
		},
		Temperature: 0.9,
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return "", fmt.Errorf("encode topic request: %w", err)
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
