package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"regexp"
	"strings"
	"unicode"
)

const maxWordFeedbackRequest = 20 << 20

var (
	wordTokenPattern       = regexp.MustCompile(`[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*`)
	errInvalidWordFeedback = errors.New("invalid word feedback request")
)

type TimedWord struct {
	Text       string   `json:"word"`
	Start      float64  `json:"start"`
	End        float64  `json:"end"`
	AvgLogProb *float64 `json:"avg_logprob,omitempty"`
	NoSpeech   *float64 `json:"no_speech_prob,omitempty"`
}

type WordTranscript struct {
	Text     string      `json:"text"`
	Duration float64     `json:"duration"`
	Words    []TimedWord `json:"words"`
}

type WordTranscriber interface {
	TranscribeWords(context.Context, []byte) (WordTranscript, error)
}

type WordFeedback struct {
	SourceMessageID      string `json:"source_message_id"`
	Word                 string `json:"word"`
	TokenIndex           int    `json:"token_index"`
	OccurrenceIndex      int    `json:"occurrence_index"`
	StartMs              *int64 `json:"start_ms,omitempty"`
	EndMs                *int64 `json:"end_ms,omitempty"`
	FullTurn             bool   `json:"full_turn"`
	RecognitionUncertain bool   `json:"recognition_uncertain"`
}

type textToken struct {
	text  string
	start int
	end   int
}

func newWordFeedbackHandler(transcriber WordTranscriber) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if transcriber == nil {
			writeReviewError(w, http.StatusBadGateway, "stt_not_configured")
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxWordFeedbackRequest)
		if err := r.ParseMultipartForm(maxWordFeedbackRequest); err != nil {
			writeReviewError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		if r.MultipartForm != nil {
			defer r.MultipartForm.RemoveAll()
		}
		messageID, transcript, quote, correction := r.FormValue("message_id"), r.FormValue("transcript"), r.FormValue("quote"), r.FormValue("correction")
		if len(messageID) == 0 || len(messageID) > 128 || len(transcript) == 0 || len(transcript) > maxReviewText || len(quote) == 0 || len(quote) > maxReviewText || len(correction) == 0 || len(correction) > maxReviewText {
			writeReviewError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		if !strings.Contains(transcript, quote) {
			writeReviewError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		file, _, err := r.FormFile("audio")
		if err != nil {
			writeReviewError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		defer file.Close()
		audio, err := io.ReadAll(io.LimitReader(file, maxWordFeedbackRequest+1))
		if err != nil || len(audio) == 0 || len(audio) > maxWordFeedbackRequest {
			writeReviewError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		result, err := transcriber.TranscribeWords(r.Context(), audio)
		if err != nil {
			writeReviewError(w, http.StatusBadGateway, "upstream_error")
			return
		}
		feedback, err := mapWordFeedback(messageID, transcript, quote, correction, result)
		if err != nil {
			writeReviewError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(feedback)
	})
}

func mapWordFeedback(messageID, transcript, quote, correction string, words WordTranscript) (WordFeedback, error) {
	quoteStart, ok := uniqueQuoteRange(transcript, quote)
	if !ok {
		if strings.Contains(transcript, quote) {
			return WordFeedback{SourceMessageID: messageID, FullTurn: true, RecognitionUncertain: true}, nil
		}
		return WordFeedback{}, errInvalidWordFeedback
	}
	textWords, quoteWords := tokenize(transcript), tokenize(quote)
	if len(textWords) == 0 || len(quoteWords) == 0 || !sameWordsBetween(textWords, quoteWords, quoteStart, quoteStart+len(quote)) {
		return WordFeedback{}, errInvalidWordFeedback
	}
	first := -1
	for i, token := range textWords {
		if token.start >= quoteStart && token.end <= quoteStart+len(quote) {
			first = i
			break
		}
	}
	if first < 0 {
		return WordFeedback{}, errInvalidWordFeedback
	}
	focusInQuote, preciseTarget := changedTokenIndex(quoteWords, tokenize(correction))
	focusIndex := first + focusInQuote
	if focusIndex < first || focusIndex >= first+len(quoteWords) || focusIndex >= len(textWords) {
		return WordFeedback{}, errInvalidWordFeedback
	}
	feedback := WordFeedback{
		SourceMessageID:      messageID,
		Word:                 textWords[focusIndex].text,
		TokenIndex:           focusIndex,
		OccurrenceIndex:      occurrenceIndex(textWords, focusIndex),
		FullTurn:             true,
		RecognitionUncertain: true,
	}
	asrWords := make([]textToken, len(words.Words))
	for index, word := range words.Words {
		asrWords[index] = textToken{text: normalizeWord(word.Text)}
	}
	if !equalTokenTexts(textWords, asrWords) || !equalTokenTexts(textWords, tokenize(words.Text)) || focusIndex >= len(words.Words) || !preciseTarget || !validRecordingDuration(words.Duration) {
		return feedback, nil
	}
	word := words.Words[focusIndex]
	if !validWordBoundary(word, words.Duration) || word.AvgLogProb == nil || word.NoSpeech == nil || *word.AvgLogProb < -0.5 || *word.NoSpeech > 0.6 {
		return feedback, nil
	}
	startMs := int64(word.Start * 1000)
	endMs := int64(word.End * 1000)
	if endMs <= startMs {
		return feedback, nil
	}
	feedback.StartMs, feedback.EndMs = &startMs, &endMs
	feedback.FullTurn, feedback.RecognitionUncertain = false, false
	return feedback, nil
}

func uniqueQuoteRange(text, quote string) (int, bool) {
	start := strings.Index(text, quote)
	if start < 0 || strings.Index(text[start+len(quote):], quote) >= 0 {
		return 0, false
	}
	return start, true
}

func tokenize(text string) []textToken {
	matches := wordTokenPattern.FindAllStringIndex(text, -1)
	tokens := make([]textToken, 0, len(matches))
	for _, bounds := range matches {
		tokens = append(tokens, textToken{text: normalizeWord(text[bounds[0]:bounds[1]]), start: bounds[0], end: bounds[1]})
	}
	return tokens
}

func normalizeWord(word string) string {
	word = strings.ToLower(strings.ReplaceAll(word, "’", "'"))
	return strings.TrimFunc(word, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsNumber(r) && r != '\'' })
}

func sameWordsBetween(all, phrase []textToken, start, end int) bool {
	var found []textToken
	for _, token := range all {
		if token.start >= start && token.end <= end {
			found = append(found, token)
		}
	}
	return equalTokenTexts(found, phrase)
}

func equalTokenTexts(left, right []textToken) bool {
	if len(left) != len(right) {
		return false
	}
	for index := range left {
		if normalizeWord(left[index].text) != normalizeWord(right[index].text) {
			return false
		}
	}
	return true
}

func changedTokenIndex(source, corrected []textToken) (int, bool) {
	if len(source) == 0 {
		return 0, false
	}
	rows := len(source) + 1
	cols := len(corrected) + 1
	lcs := make([][]int, rows)
	for i := range lcs {
		lcs[i] = make([]int, cols)
	}
	for i := len(source) - 1; i >= 0; i-- {
		for j := len(corrected) - 1; j >= 0; j-- {
			if source[i].text == corrected[j].text {
				lcs[i][j] = lcs[i+1][j+1] + 1
			} else if lcs[i+1][j] >= lcs[i][j+1] {
				lcs[i][j] = lcs[i+1][j]
			} else {
				lcs[i][j] = lcs[i][j+1]
			}
		}
	}
	matched := make([]bool, len(source))
	for i, j := 0, 0; i < len(source) && j < len(corrected); {
		if source[i].text == corrected[j].text {
			matched[i] = true
			i++
			j++
		} else if lcs[i+1][j] >= lcs[i][j+1] {
			i++
		} else {
			j++
		}
	}
	var changed []int
	for index, ok := range matched {
		if !ok {
			changed = append(changed, index)
		}
	}
	if len(changed) == 1 {
		return changed[0], true
	}
	if len(changed) == 0 {
		return len(source) - 1, false
	}
	return changed[0], false
}

func occurrenceIndex(words []textToken, target int) int {
	occurrence := 0
	for index := 0; index < target; index++ {
		if words[index].text == words[target].text {
			occurrence++
		}
	}
	return occurrence
}

func validWordBoundary(word TimedWord, duration float64) bool {
	return word.Text != "" && finiteNonnegative(word.Start) && finiteNonnegative(word.End) && word.Start < word.End && word.End <= duration
}

func validRecordingDuration(duration float64) bool {
	return finiteNonnegative(duration) && duration > 0 && duration <= float64(math.MaxInt64)/1000
}

func finiteNonnegative(value float64) bool {
	return !math.IsNaN(value) && !math.IsInf(value, 0) && value >= 0
}
