package main

import (
	"encoding/json"
	"strings"
	"unicode/utf8"
)

// The model selects text only. All positions are resolved against the original transcript.
type reviewAnchor struct {
	Turn       int    `json:"turn"`
	Target     string `json:"target"`
	Occurrence int    `json:"occurrence"`
}

func (anchor *reviewAnchor) UnmarshalJSON(data []byte) error {
	type fields reviewAnchor
	var decoded fields
	// A malformed optional anchor must still allow the text review and full playback.
	if json.Unmarshal(data, &decoded) == nil {
		*anchor = reviewAnchor(decoded)
	}
	return nil
}

type reviewTextRange struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

type reviewAudioReference struct {
	Turn int              `json:"turn"`
	Text *reviewTextRange `json:"text,omitempty"`
}

func (item reviewCorrection) audioReferences(transcripts []string) []reviewAudioReference {
	var candidates []reviewAudioReference
	for index, transcript := range transcripts {
		if strings.Contains(transcript, item.Quote) {
			candidates = append(candidates, reviewAudioReference{Turn: index + 1})
		}
	}
	anchor := item.Anchor
	if anchor == nil || len(candidates) != 1 {
		return candidates
	}
	for _, candidate := range candidates {
		if candidate.Turn != anchor.Turn {
			continue
		}
		transcript := transcripts[candidate.Turn-1]
		quoteStart := strings.Index(transcript, item.Quote)
		if !strings.Contains(transcript[quoteStart+1:], item.Quote) {
			candidate.Text = anchor.textRange(transcript, item.Quote, quoteStart)
		}
		return []reviewAudioReference{candidate}
	}
	return candidates
}

func (anchor reviewAnchor) textRange(transcript, quote string, quoteStart int) *reviewTextRange {
	if !validReviewText(anchor.Target, len(quote)) || anchor.Occurrence < 1 {
		return nil
	}
	words := wordPattern.FindAllStringIndex(transcript, -1)
	starts, ends := make(map[int]bool, len(words)), make(map[int]bool, len(words))
	for _, word := range words {
		starts[word[0]], ends[word[1]] = true, true
	}
	occurrence := 0
	for from := 0; from < len(quote); {
		offset := strings.Index(quote[from:], anchor.Target)
		if offset < 0 {
			break
		}
		start := quoteStart + from + offset
		end := start + len(anchor.Target)
		if starts[start] && ends[end] {
			occurrence++
			if occurrence == anchor.Occurrence {
				textStart := utf8.RuneCountInString(transcript[:start])
				return &reviewTextRange{Start: textStart, End: textStart + utf8.RuneCountInString(anchor.Target)}
			}
		}
		from += offset + 1
	}
	return nil
}
