package main

import (
	"encoding/json"
	"math/rand"
	"net/http"
)

var warmUpTopics = []string{
	"What's the best meal you've had recently?",
	"If you could travel anywhere tomorrow, where would you go?",
	"What's a hobby you've always wanted to try?",
	"Describe your favourite season in a few sentences.",
	"What was the last movie or show that made you laugh?",
	"If you could have dinner with any historical figure, who would it be?",
	"What does your ideal weekend look like?",
	"What's one skill you'd like to learn this year?",
	"Tell me about a book or article that changed your perspective.",
	"If you could instantly speak any language fluently, which one would you choose?",
}

func newTopicsHandler() http.Handler {
	used := make(map[int]bool)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if len(used) >= len(warmUpTopics) {
			// All topics have been shown — reset the pool.
			used = make(map[int]bool)
		}
		var idx int
		for {
			idx = rand.Intn(len(warmUpTopics))
			if !used[idx] {
				break
			}
		}
		used[idx] = true
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(struct {
			Topic string `json:"topic"`
		}{warmUpTopics[idx]})
	})
}