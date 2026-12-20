package main

import (
	"regexp"
	"strings"
)

// Only sentences the user explicitly states are remembered. There is no
// inference about residence, age, health or other facts the user did not say.
var factPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)\bI (?:really )?(?:enjoy|like|love|prefer) ([^.!?\n]+)`),
	regexp.MustCompile(`(?i)\bI(?:'m| am) (?:really )?interested in ([^.!?\n]+)`),
	regexp.MustCompile(`(?i)\bI(?:'ve| have) been (?:learning|playing|doing|studying) ([^.!?\n]+)`),
	regexp.MustCompile(`(?i)\bI work as (?:an? )?([^.!?\n]+)`),
	regexp.MustCompile(`(?i)\bMy (?:favourite|favorite) ([^.!?\n]+?) is ([^.!?\n]+)`),
}

func extractFacts(text string) []string {
	var facts []string
	seen := map[string]bool{}
	for _, pattern := range factPatterns {
		for _, match := range pattern.FindAllStringSubmatch(text, 3) {
			var fact string
			switch len(match) {
			case 2:
				fact = strings.TrimSpace(match[1])
			case 3:
				fact = "My favourite " + strings.TrimSpace(match[1]) + " is " + strings.TrimSpace(match[2])
			}
			fact = strings.Trim(fact, " \t,.;:!?\"'")
			if len(fact) < 2 || len(fact) > 120 {
				continue
			}
			key := strings.ToLower(fact)
			if seen[key] {
				continue
			}
			seen[key] = true
			facts = append(facts, strings.ToLower(fact[:1])+fact[1:])
		}
	}
	if len(facts) > 5 {
		facts = facts[:5]
	}
	return facts
}
