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

func (g *Groq) TranscribeWords(ctx context.Context, audio []byte) (WordTranscript, error) {
	silent, err := checkDigitalSilence(ctx, audio)
	if err != nil {
		return WordTranscript{}, err
	}
	if silent {
		return WordTranscript{}, errInvalidAudio
	}
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	file, err := writer.CreateFormFile("file", "turn.webm")
	if err != nil {
		return WordTranscript{}, ErrGroqResponse
	}
	if _, err := file.Write(audio); err != nil {
		return WordTranscript{}, ErrGroqResponse
	}
	for key, value := range map[string]string{
		"model":                     transcriptionModel,
		"response_format":           "verbose_json",
		"timestamp_granularities[]": "word",
	} {
		if err := writer.WriteField(key, value); err != nil {
			return WordTranscript{}, ErrGroqResponse
		}
	}
	if err := writer.WriteField("timestamp_granularities[]", "segment"); err != nil {
		return WordTranscript{}, ErrGroqResponse
	}
	if err := writer.Close(); err != nil {
		return WordTranscript{}, ErrGroqResponse
	}
	req, cancel, err := g.newRequest(ctx, http.MethodPost, "/audio/transcriptions", &body)
	if err != nil {
		return WordTranscript{}, err
	}
	defer cancel()
	req.Header.Set("Content-Type", writer.FormDataContentType())
	var response struct {
		Text     *string `json:"text"`
		Duration float64 `json:"duration"`
		Words    []struct {
			Word  string  `json:"word"`
			Start float64 `json:"start"`
			End   float64 `json:"end"`
		} `json:"words"`
		Segments []struct {
			Start        float64  `json:"start"`
			End          float64  `json:"end"`
			AvgLogProb   *float64 `json:"avg_logprob"`
			NoSpeechProb *float64 `json:"no_speech_prob"`
		} `json:"segments"`
	}
	if err := g.doJSON(req, &response); err != nil {
		return WordTranscript{}, err
	}
	if response.Text == nil || response.Duration <= 0 {
		return WordTranscript{}, ErrGroqResponse
	}
	result := WordTranscript{Text: strings.TrimSpace(*response.Text), Duration: response.Duration, Words: make([]TimedWord, 0, len(response.Words))}
	for _, item := range response.Words {
		word := TimedWord{Text: strings.TrimSpace(item.Word), Start: item.Start, End: item.End}
		midpoint := (item.Start + item.End) / 2
		for _, segment := range response.Segments {
			if midpoint >= segment.Start && midpoint < segment.End {
				word.AvgLogProb = segment.AvgLogProb
				word.NoSpeech = segment.NoSpeechProb
				break
			}
		}
		result.Words = append(result.Words, word)
	}
	return result, nil
}

func (g *Groq) Reply(ctx context.Context, history []DialogueMessage, transcript, level, partnerID string) (string, error) {
	return g.ReplyWithMemory(ctx, history, transcript, level, partnerID, nil)
}

func (g *Groq) ReplyWithMemory(ctx context.Context, history []DialogueMessage, transcript, level, partnerID string, memory []MemoryFact) (string, error) {
	type chatMessage struct {
		Role    string `json:"role"`
		Content string `json:"content"`
	}
	partner, ok := findConversationPartner(partnerID)
	if !ok {
		return "", ErrUnknownPartner
	}
	systemPrompt := partner.SystemInstructions + " Continue the conversation naturally in English. Do not correct or explain the user's English. Keep the reply connected to the user's topic."
	if level == "advanced" {
		systemPrompt += " Use varied, precise vocabulary and richer, more complex sentence structures while remaining clear and natural."
	} else {
		systemPrompt += " Use short, clear sentences and common everyday words. Keep the reply brief."
	}
	if len(memory) > 0 {
		var facts []string
		for _, fact := range memory {
			value := strings.TrimSpace(fact.Value)
			if value != "" && len(value) <= 500 {
				facts = append(facts, value)
			}
		}
		if len(facts) > 0 {
			systemPrompt += " Use these explicit user preferences only when relevant to the conversation; do not infer additional personal facts: " + strings.Join(facts, "; ") + "."
		}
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

func (g *Groq) Review(ctx context.Context, turns []ReviewTurn) (ConversationReview, error) {
	type chatMessage struct {
		Role    string `json:"role"`
		Content string `json:"content"`
	}
	systemPrompt := `Review the completed English conversation only when requested. Return one JSON object with exactly these fields: positive_example {source_message_id, quote, explanation}, corrections [{source_message_id, quote, correction, explanation, category}], and assessment {grammar, tense_consistency, vocabulary, coherence}. Quote exact, contiguous spans from user turns and use their message_id. Never cite Buddy turns or invent a quote. Include only clearly supported corrections; corrections may be an empty array. Use one stable correction category from grammar, tense_consistency, vocabulary, coherence, other. Choose one useful successful phrase and explain its strength.\n\nFor each assessment criterion, return either {"status":"insufficient_data"} or {"score":1..5,"evidence":[{"source_message_id":"...","quote":"..."},{"source_message_id":"...","quote":"..."}],"explanation":"..."}. Use at least two distinct exact evidence quotes for every score. Assess grammar for forms and sentence structure; tense_consistency for time references across clauses, with a clear time reference in each evidence quote; vocabulary for range and precision; coherence for connected turns or a sustained narrative. Assess each criterion independently and return insufficient_data when its evidence rule is not met. Do not combine criteria or invent examples. Score anchors: 1 frequent difficulty obscures meaning; 2 basic control with frequent issues; 3 generally understandable with noticeable gaps; 4 strong control with occasional issues; 5 consistently effective and appropriate use. Keep explanations concise and supportive. Do not add markdown.`
	encodedTurns, err := json.Marshal(turns)
	if err != nil {
		return ConversationReview{}, ErrGroqResponse
	}
	payload := struct {
		Model          string        `json:"model"`
		Messages       []chatMessage `json:"messages"`
		ResponseFormat struct {
			Type string `json:"type"`
		} `json:"response_format"`
	}{Model: chatModel, Messages: []chatMessage{
		{Role: "system", Content: systemPrompt},
		{Role: "user", Content: string(encodedTurns)},
	}}
	payload.ResponseFormat.Type = "json_object"
	encoded, err := json.Marshal(payload)
	if err != nil {
		return ConversationReview{}, ErrGroqResponse
	}
	req, cancel, err := g.newRequest(ctx, http.MethodPost, "/chat/completions", bytes.NewReader(encoded))
	if err != nil {
		return ConversationReview{}, err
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
		return ConversationReview{}, err
	}
	if len(response.Choices) == 0 || strings.TrimSpace(response.Choices[0].Message.Content) == "" {
		return ConversationReview{}, ErrGroqResponse
	}
	var result ConversationReview
	decoder := json.NewDecoder(strings.NewReader(response.Choices[0].Message.Content))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&result) != nil || decoder.Decode(new(any)) != io.EOF {
		return ConversationReview{}, ErrGroqResponse
	}
	return result, nil
}

func (g *Groq) GeneratePractice(ctx context.Context, finding PracticeFinding, target string, attempt int, previousPrompt string) (string, error) {
	input, err := json.Marshal(struct {
		Finding        PracticeFinding `json:"finding"`
		TargetSkill    string          `json:"target_skill"`
		Attempt        int             `json:"attempt"`
		PreviousPrompt string          `json:"previous_prompt,omitempty"`
	}{finding, target, attempt, previousPrompt})
	if err != nil {
		return "", ErrGroqResponse
	}
	systemPrompt := "Create one concise English speaking exercise based only on the supplied review finding. Keep target_skill exactly as supplied. For past_tense, ask the learner to describe what they did yesterday or another completed past event. Other targets must practice the supplied grammar form, word choice, or connected speech. If a previous prompt is supplied, produce an equivalent fresh prompt for the same target. Return JSON with only target_skill and prompt. Do not include an answer or general conversation reply."
	content, err := g.structuredChat(ctx, systemPrompt, string(input))
	if err != nil {
		return "", err
	}
	var result struct {
		TargetSkill string `json:"target_skill"`
		Prompt      string `json:"prompt"`
	}
	if err := decodeStrictJSON(content, &result); err != nil || result.TargetSkill != target {
		return "", ErrGroqResponse
	}
	return result.Prompt, nil
}

func (g *Groq) EvaluatePractice(ctx context.Context, finding PracticeFinding, target, prompt, answer string, attempt int) (PracticeFeedback, error) {
	input, err := json.Marshal(struct {
		Finding     PracticeFinding `json:"finding"`
		TargetSkill string          `json:"target_skill"`
		Prompt      string          `json:"prompt"`
		Answer      string          `json:"answer"`
		Attempt     int             `json:"attempt"`
	}{finding, target, prompt, answer, attempt})
	if err != nil {
		return PracticeFeedback{}, ErrGroqResponse
	}
	systemPrompt := "Evaluate only the supplied target_skill in the learner's exercise answer. Keep target_skill exactly as supplied. Return status applied when the answer demonstrates the target and needs_practice otherwise. Include an exact contiguous evidence_quote copied from the answer and a concise explanation focused only on that target, with one next step. Do not correct unrelated issues or continue a general conversation. Return JSON with only target_skill, status, evidence_quote, and explanation."
	content, err := g.structuredChat(ctx, systemPrompt, string(input))
	if err != nil {
		return PracticeFeedback{}, err
	}
	var result PracticeFeedback
	if err := decodeStrictJSON(content, &result); err != nil {
		return PracticeFeedback{}, ErrGroqResponse
	}
	return result, nil
}

func (g *Groq) structuredChat(ctx context.Context, systemPrompt, input string) (string, error) {
	type chatMessage struct {
		Role    string `json:"role"`
		Content string `json:"content"`
	}
	payload := struct {
		Model          string        `json:"model"`
		Messages       []chatMessage `json:"messages"`
		ResponseFormat struct {
			Type string `json:"type"`
		} `json:"response_format"`
	}{Model: chatModel, Messages: []chatMessage{{Role: "system", Content: systemPrompt}, {Role: "user", Content: input}}}
	payload.ResponseFormat.Type = "json_object"
	encoded, err := json.Marshal(payload)
	if err != nil {
		return "", ErrGroqResponse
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

func decodeStrictJSON(input string, target any) error {
	decoder := json.NewDecoder(strings.NewReader(input))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return ErrGroqResponse
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return ErrGroqResponse
	}
	return nil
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
