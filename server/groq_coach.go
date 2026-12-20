package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

const reviewSystemPrompt = `You are a careful English speaking coach. Analyse only the user's messages in the supplied dialogue. Return strict JSON with this shape:
{"praise":[{"quote":"exact phrase from a user message","explanation":"why it works"}],
 "corrections":[{"messageIndex":0,"quote":"exact phrase from that user message","correction":"corrected phrase","explanation":"short reason","category":"grammar|tense|vocabulary|cohesion|pronunciation","word":"one word from the quote","uncertain":false}],
 "scores":[{"criterion":"grammar","value":80,"evidence":"exact user phrase","explanation":"why this score"},{"criterion":"tense","value":null,"evidence":"","explanation":""},{"criterion":"vocabulary","value":80,"evidence":"exact user phrase","explanation":"why"},{"criterion":"cohesion","value":80,"evidence":"exact user phrase","explanation":"why"}]}
Rules: quote exactly what the user said; never invent an error; if there is no error use an empty corrections array; if a message has no reliable word timings, set uncertain true and omit word timing fields; if there is not enough evidence for a criterion, set value to null. Include every criterion exactly once. No markdown, no extra text.`

func (g *Groq) Review(ctx context.Context, messages []ReviewMessage, memories []string) (Review, error) {
	input, err := json.Marshal(struct {
		Messages []ReviewMessage `json:"messages"`
		Memories []string        `json:"memories,omitempty"`
	}{messages, memories})
	if err != nil {
		return Review{}, err
	}
	content, err := g.chat(ctx, reviewSystemPrompt, string(input), 0.2)
	if err != nil {
		return Review{}, err
	}
	var review Review
	if err := json.Unmarshal([]byte(extractJSONObject(content)), &review); err != nil {
		return Review{}, ErrGroqResponse
	}
	return review, nil
}

func (g *Groq) Practice(ctx context.Context, category, quote string) (string, error) {
	system := "You design one short spoken-English exercise. Reply with the exercise only, in English, at most three sentences."
	user := fmt.Sprintf("The learner made a mistake in this phrase: %q. Category: %s. Ask them to produce a new sentence that practises exactly this difficulty.", quote, category)
	return g.chat(ctx, system, user, 0.7)
}

func (g *Groq) PracticeFeedback(ctx context.Context, exercise, answer, category string) (string, error) {
	system := "You are an encouraging English coach. Give brief feedback in Russian on the learner's answer, then one concrete tip. Do not start a new exercise."
	user := fmt.Sprintf("Exercise: %s\nCategory: %s\nLearner answer: %s", exercise, category, answer)
	return g.chat(ctx, system, user, 0.4)
}

func (g *Groq) chat(ctx context.Context, system, user string, temperature float64) (string, error) {
	payload := struct {
		Model       string        `json:"model"`
		Messages    []chatMessage `json:"messages"`
		Temperature float64       `json:"temperature"`
	}{
		Model: chatModel,
		Messages: []chatMessage{
			{Role: "system", Content: system},
			{Role: "user", Content: user},
		},
		Temperature: temperature,
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	req, cancel, err := g.newRequest(ctx, "POST", "/chat/completions", bytes.NewReader(encoded))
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

func extractJSONObject(text string) string {
	text = strings.TrimSpace(text)
	if start := strings.Index(text, "{"); start >= 0 {
		if end := strings.LastIndex(text, "}"); end > start {
			return text[start : end+1]
		}
	}
	return text
}
