package main

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func TestReviewAudioAnchor(t *testing.T) {
	const phrase = "I go to work every day, but yesterday I go to the park"
	full := "🎙 " + phrase
	correction := reviewCorrection{Quote: phrase, Anchor: &reviewAnchor{Turn: 2, Target: "go", Occurrence: 2}}
	references := correction.audioReferences([]string{"Hello", full})
	if len(references) != 1 || references[0].Turn != 2 || references[0].Text == nil {
		t.Fatalf("references = %+v", references)
	}
	span := references[0].Text
	chars := []rune(full)
	if string(chars[span.Start:span.End]) != "go" || !strings.HasSuffix(string(chars[:span.Start]), "yesterday I ") {
		t.Fatalf("range = %+v", span)
	}
	candidates := correction.audioReferences([]string{phrase, phrase})
	if !reflect.DeepEqual(candidates, []reviewAudioReference{{Turn: 1}, {Turn: 2}}) {
		t.Fatalf("ambiguous turns = %+v", candidates)
	}
	correction.Anchor.Occurrence = 3
	if got := correction.audioReferences([]string{"Hello", full}); !reflect.DeepEqual(got, []reviewAudioReference{{Turn: 2}}) {
		t.Fatalf("invalid occurrence = %+v", got)
	}
	correction.Anchor.Target, correction.Anchor.Occurrence = "go", 1
	if got := correction.audioReferences([]string{"Hello", phrase + ". " + phrase}); !reflect.DeepEqual(got, []reviewAudioReference{{Turn: 2}}) {
		t.Fatalf("repeated quote = %+v", got)
	}
}

func TestTranscriptAudioKeepsConfidenceWhenBoundariesAreInvalid(t *testing.T) {
	var words []groqWord
	if err := json.Unmarshal([]byte(`[
		{"word":"Go","start":0.1,"end":0.5},
		{"word":"go","start":0.55,"end":0.75},
		{"word":"now","start":0.8,"end":1.1}
	]`), &words); err != nil {
		t.Fatal(err)
	}
	low := -0.8
	segments := []groqSegment{{Text: "Go,"}, {Text: "go now.", AvgLogprob: &low}}
	result := transcriptionWithAudio("Go, go now.", words, segments)
	if len(result.Words) != 3 || result.Words[1].Interval == nil ||
		*result.Words[1].Interval != (audioInterval{StartMs: 550, EndMs: 750}) || result.Words[1].TextStart != 4 {
		t.Fatalf("second occurrence = %+v", result.Words)
	}
	words[1].Start, words[1].End = words[0].Start, words[0].End
	result = transcriptionWithAudio("Go, go now.", words, segments)
	if len(result.Words) != 3 || result.Words[0].Interval != nil || result.Words[1].Interval != nil ||
		result.Words[2].Interval == nil || result.Words[0].Uncertain || !result.Words[1].Uncertain {
		t.Fatalf("overlapping boundaries = %+v", result.Words)
	}
	words[1].Word = "went"
	result = transcriptionWithAudio("Go, go now.", words, segments)
	if result.Words[2].Interval != nil || !result.Words[1].Uncertain {
		t.Fatalf("mismatched provider words = %+v", result.Words)
	}
}
