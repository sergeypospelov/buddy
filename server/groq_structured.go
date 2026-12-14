package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
)

// structuredChat sends one strict-JSON chat request and decodes the message
// content into target. Groq's strict schema mode requires every property to be
// listed in "required", so the feature prompts always return complete objects.
func (g *Groq) structuredChat(ctx context.Context, name string, schema json.RawMessage, system, user string, target any) error {
	payload := map[string]any{
		"model": chatModel,
		"messages": []map[string]string{
			{"role": "system", "content": system},
			{"role": "user", "content": user},
		},
		"response_format": map[string]any{
			"type":        "json_schema",
			"json_schema": map[string]any{"name": name, "strict": true, "schema": schema},
		},
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("encode %s request: %w", name, err)
	}
	req, cancel, err := g.newRequest(ctx, http.MethodPost, "/chat/completions", bytes.NewReader(encoded))
	if err != nil {
		return err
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
		return err
	}
	if len(response.Choices) == 0 {
		return ErrGroqResponse
	}
	if response.Choices[0].Message.Content == "" {
		return ErrGroqResponse
	}
	if err := json.Unmarshal([]byte(response.Choices[0].Message.Content), target); err != nil {
		return ErrGroqResponse
	}
	return nil
}
