package main

import (
	"math"
	"regexp"
	"strings"
	"unicode/utf8"
)

type audioInterval struct {
	StartMs int `json:"startMs"`
	EndMs   int `json:"endMs"`
}

type transcriptWord struct {
	TextStart int            `json:"textStart"`
	TextEnd   int            `json:"textEnd"`
	Interval  *audioInterval `json:"interval,omitempty"`
	Uncertain bool           `json:"uncertain,omitempty"`
}

type transcription struct {
	Text  string
	Words []transcriptWord
}

type groqWord struct {
	Word  string   `json:"word"`
	Start *float64 `json:"start"`
	End   *float64 `json:"end"`
}

type groqSegment struct {
	Text         string   `json:"text"`
	AvgLogprob   *float64 `json:"avg_logprob"`
	NoSpeechProb *float64 `json:"no_speech_prob"`
}

var wordPattern = regexp.MustCompile(`[\pL\pN][\pL\pN\pM]*(?:['’\-][\pL\pN][\pL\pN\pM]*)*`)

func normalizedWords(text string) []string {
	words := wordPattern.FindAllString(text, -1)
	for i, word := range words {
		words[i] = strings.ToLower(strings.ReplaceAll(word, "’", "'"))
	}
	return words
}

func transcriptionWithAudio(text string, providerWords []groqWord, segments []groqSegment) transcription {
	result := transcription{Text: text}
	positions := wordPattern.FindAllStringIndex(text, -1)
	start, previous := 0, 0
	for _, position := range positions {
		start += utf8.RuneCountInString(text[previous:position[0]])
		end := start + utf8.RuneCountInString(text[position[0]:position[1]])
		result.Words = append(result.Words, transcriptWord{TextStart: start, TextEnd: end})
		start, previous = end, position[1]
	}
	words := normalizedWords(text)

	if len(providerWords) == len(words) {
		matches := true
		for i, item := range providerWords {
			parts := normalizedWords(item.Word)
			if len(parts) != 1 || parts[0] != words[i] {
				matches = false
				break
			}
		}
		if matches {
			var previous *audioInterval
			var previousIndex int
			for i, item := range providerWords {
				current := item.interval()
				if current == nil {
					continue
				}
				result.Words[i].Interval = current
				// A repeated word with a duplicated or overlapping range is ambiguous.
				if previous != nil && previous.EndMs > current.StartMs {
					result.Words[previousIndex].Interval = nil
					result.Words[i].Interval = nil
				}
				previous, previousIndex = current, i
			}
		}
	}

	// Match confidence by transcript position, independently of word timestamps.
	var confidence []bool
	for _, segment := range segments {
		for _, word := range normalizedWords(segment.Text) {
			if len(confidence) >= len(words) || word != words[len(confidence)] {
				return result
			}
			confidence = append(confidence, segment.AvgLogprob != nil && *segment.AvgLogprob <= -0.5)
		}
	}
	if len(confidence) == len(words) {
		for i, uncertain := range confidence {
			result.Words[i].Uncertain = uncertain
		}
	}
	return result
}

func (word groqWord) interval() *audioInterval {
	if word.Start == nil || word.End == nil || *word.Start < 0 || *word.End <= *word.Start || *word.End > 24*60*60 {
		return nil
	}
	start := int(math.Round(*word.Start * 1000))
	end := int(math.Round(*word.End * 1000))
	if end <= start {
		return nil
	}
	return &audioInterval{StartMs: start, EndMs: end}
}
