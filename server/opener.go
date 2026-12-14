package main

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

const (
	maxOpenerBody     = 16 << 10
	maxOpenerExcludes = 64
)

// warmupQuestions is a curated bank of English conversation starters. A static
// bank keeps the suggestion instant and free of an extra provider round trip;
// the handler still guarantees that a repeated request never shows the same
// question twice in a row.
var warmupQuestions = []string{
	"What did you enjoy doing last weekend?",
	"If you could learn one new skill, what would it be?",
	"What place would you like to visit, and why?",
	"Tell me about a meal you really enjoyed.",
	"What is something small that made you smile this week?",
	"If you had a free afternoon tomorrow, how would you spend it?",
	"What kind of music have you been listening to lately?",
	"Describe a person who always makes you laugh.",
	"What is the best film you have seen recently?",
	"If you could meet any person in the world, who would it be?",
	"What do you usually do to relax after a busy day?",
	"Tell me about a tradition you enjoy with your family or friends.",
	"What is one thing you would like to get better at this year?",
	"Describe your favourite season and what you like about it.",
	"What is a hobby you have always wanted to try?",
	"If you could live anywhere for a year, where would you go?",
}

type openerRequest struct {
	// Exclude is the ordered list of questions already shown in this
	// conversation. Previous is accepted as a compatibility alias.
	Exclude  []string `json:"exclude"`
	Previous []string `json:"previous"`
}

func newOpenerHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		req, ok := parseOpenerRequest(r)
		if !ok {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		excluded := make(map[string]bool, len(req.Exclude)+len(req.Previous))
		var last string
		for _, question := range append(append([]string{}, req.Exclude...), req.Previous...) {
			question = strings.TrimSpace(question)
			if question == "" {
				continue
			}
			excluded[question] = true
			last = question
		}
		opener := ""
		for _, candidate := range warmupQuestions {
			if !excluded[candidate] {
				opener = candidate
				break
			}
		}
		if opener == "" {
			// Every question has already been shown. Cycle, but never repeat
			// the immediately previous question.
			for _, candidate := range warmupQuestions {
				if candidate != last {
					opener = candidate
					break
				}
			}
			if opener == "" {
				opener = warmupQuestions[0]
			}
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		json.NewEncoder(w).Encode(map[string]string{"opener": opener})
	})
}

func parseOpenerRequest(r *http.Request) (openerRequest, bool) {
	var req openerRequest
	if strings.TrimSpace(strings.Split(r.Header.Get("Content-Type"), ";")[0]) != "application/json" {
		return req, false
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxOpenerBody+1))
	if err != nil || len(body) > maxOpenerBody {
		return req, false
	}
	if json.Unmarshal(body, &req) != nil {
		return req, false
	}
	if len(req.Exclude)+len(req.Previous) > maxOpenerExcludes {
		return req, false
	}
	for _, question := range append(append([]string{}, req.Exclude...), req.Previous...) {
		if len(question) > maxOpenerText {
			return req, false
		}
	}
	return req, true
}
