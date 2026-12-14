package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func openerRequestFor(t *testing.T, body string) *http.Request {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/v1/opener", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	return req
}

func TestOpenerSuggestsDifferentEnglishQuestion(t *testing.T) {
	first := warmupQuestions[0]
	req := openerRequestFor(t, `{"exclude":["`+first+`"]}`)
	rr := httptest.NewRecorder()
	newOpenerHandler().ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var got map[string]string
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	question := got["opener"]
	if question == "" || question == first || !strings.HasSuffix(question, "?") {
		t.Fatalf("question=%q first=%q", question, first)
	}
}

func TestOpenerCyclesWithoutImmediateRepeat(t *testing.T) {
	exclude := append([]string{}, warmupQuestions...)
	exclude = append(exclude, warmupQuestions[0])
	data, _ := json.Marshal(map[string][]string{"exclude": exclude})
	req := openerRequestFor(t, string(data))
	rr := httptest.NewRecorder()
	newOpenerHandler().ServeHTTP(rr, req)
	var got map[string]string
	json.Unmarshal(rr.Body.Bytes(), &got)
	if got["opener"] == warmupQuestions[0] {
		t.Fatalf("repeated the immediately previous question: %q", got["opener"])
	}
}

func TestOpenerRejectsBadRequests(t *testing.T) {
	for _, tc := range []struct {
		name        string
		body        string
		contentType string
	}{
		{"not json", `{}`, "text/plain"},
		{"malformed", `{`, "application/json"},
		{"too many", `{"exclude":[` + strings.Repeat(`"q",`, maxOpenerExcludes) + `"q"]}`, "application/json"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/v1/opener", strings.NewReader(tc.body))
			req.Header.Set("Content-Type", tc.contentType)
			rr := httptest.NewRecorder()
			newOpenerHandler().ServeHTTP(rr, req)
			if rr.Code != http.StatusBadRequest {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
		})
	}
}
