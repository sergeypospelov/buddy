package main

import (
	"strings"
	"testing"
)

func TestNormalizeOptionsDefaultsAndAliases(t *testing.T) {
	opts, ok := normalizeOptions(ReplyOptions{})
	if !ok || opts.Partner != "buddy" || opts.Level != "simple" || opts.Opener != "" {
		t.Fatalf("defaults = %+v, ok=%v", opts, ok)
	}
	opts, ok = normalizeOptions(ReplyOptions{Partner: " barista ", Level: "advanced", Opener: "  Hello?  "})
	if !ok || opts.Partner != "barista" || opts.Level != "complex" || opts.Opener != "Hello?" {
		t.Fatalf("normalized = %+v, ok=%v", opts, ok)
	}
	for _, bad := range []ReplyOptions{
		{Partner: "nobody"},
		{Level: "fluent"},
		{Opener: strings.Repeat("x", maxOpenerText+1)},
	} {
		if _, ok := normalizeOptions(bad); ok {
			t.Fatalf("accepted invalid options: %+v", bad)
		}
	}
}

func TestSystemPromptKeepsRoleLevelAndNoCorrectionRule(t *testing.T) {
	for _, tc := range []struct {
		opts ReplyOptions
		want []string
	}{
		{ReplyOptions{Partner: "barista", Level: "simple"}, []string{"Mia", "barista", "A2-B1", "never point out"}},
		{ReplyOptions{Partner: "teacher", Level: "complex"}, []string{"Mr. Clark", "teacher", "B2-C1", "never point out"}},
	} {
		prompt := systemPrompt(tc.opts)
		for _, want := range tc.want {
			if !strings.Contains(prompt, want) {
				t.Errorf("prompt for %+v lacks %q: %s", tc.opts, want, prompt)
			}
		}
	}
}
