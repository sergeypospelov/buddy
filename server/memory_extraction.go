package main

import (
	"context"
	"regexp"
	"strings"
)

type explicitMemoryFact struct {
	Value string
	Quote string
}

var explicitPreferencePatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)\bI\s+(?:really\s+)?(?:enjoy|love|like|prefer|dislike|hate)\s+[^.!?\n]{1,120}`),
	regexp.MustCompile(`(?i)\bMy\s+favorite\s+(?:activity|hobby|sport|music|food|instrument|book|film|game)\s+is\s+[^.!?\n]{1,120}`),
}

// Only direct first-person preference statements are eligible. This deliberately
// ignores inferred location, identity, and other facts without an explicit quote.
func extractExplicitMemoryFacts(transcript string) []explicitMemoryFact {
	out := []explicitMemoryFact{}
	for _, pattern := range explicitPreferencePatterns {
		for _, match := range pattern.FindAllString(transcript, -1) {
			quote := strings.TrimSpace(strings.TrimRight(match, ",;:"))
			value := strings.TrimSpace(quote)
			if strings.HasPrefix(strings.ToLower(value), "i ") {
				value = strings.TrimSpace(value[2:])
			}
			if len(strings.Fields(value)) > 14 {
				continue
			}
			if value != "" {
				out = append(out, explicitMemoryFact{Value: value, Quote: quote})
			}
		}
	}
	return out
}

func memoryForPrincipal(ctx context.Context, store WorkspaceStore, owner string) []MemoryFact {
	state, err := store.Memory(ctx, owner)
	if err != nil || !state.Enabled {
		return []MemoryFact{}
	}
	if len(state.Facts) > 20 {
		state.Facts = state.Facts[len(state.Facts)-20:]
	}
	return state.Facts
}

func knownReviewCategory(category string) bool {
	for _, candidate := range reviewErrorCategories {
		if category == candidate {
			return true
		}
	}
	return false
}
