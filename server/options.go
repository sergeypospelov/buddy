package main

import (
	"context"
	"strings"
)

const (
	defaultDifficulty = "simple"
	defaultPersona    = "teacher"
)

type TurnOptions struct {
	Difficulty string
	Persona    string
}

type turnOptionsKey struct{}

func withTurnOptions(ctx context.Context, opts TurnOptions) context.Context {
	return context.WithValue(ctx, turnOptionsKey{}, normalizeTurnOptions(opts))
}

func turnOptionsFromContext(ctx context.Context) TurnOptions {
	if opts, ok := ctx.Value(turnOptionsKey{}).(TurnOptions); ok {
		return normalizeTurnOptions(opts)
	}
	return TurnOptions{Difficulty: defaultDifficulty, Persona: defaultPersona}
}

func normalizeTurnOptions(opts TurnOptions) TurnOptions {
	if opts.Difficulty == "" {
		opts.Difficulty = defaultDifficulty
	}
	if opts.Persona == "" {
		opts.Persona = defaultPersona
	}
	return opts
}

func validDifficulty(value string) bool {
	return value == "simple" || value == "advanced"
}

func validPersona(value string) bool {
	return value == "teacher" || value == "barista"
}

func buildSystemPrompt(opts TurnOptions) string {
	opts = normalizeTurnOptions(opts)
	var personaPrompt string
	switch opts.Persona {
	case "barista":
		personaPrompt = "You are Mia, a friendly coffee shop barista helping the user practice everyday English by taking orders and chatting warmly at the counter."
	default:
		personaPrompt = "You are Sam, a friendly conversational English practice teacher. Ask engaging follow-up questions and help the user keep speaking naturally."
	}

	var difficultyPrompt string
	switch opts.Difficulty {
	case "advanced":
		difficultyPrompt = "Use richer, more varied vocabulary and natural idiomatic expressions while staying on the same topic."
	default:
		difficultyPrompt = "Use short sentences and simple everyday vocabulary suitable for a beginner or lower-intermediate learner."
	}

	return strings.Join([]string{
		personaPrompt,
		difficultyPrompt,
		"Continue the conversation naturally in English. Do not correct or explain the user's English during the conversation; reply briefly with a conversational question or comment.",
	}, " ")
}
