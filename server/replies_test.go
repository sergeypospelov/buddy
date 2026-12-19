package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func replyRequestForTest(body string) *http.Request {
	r := httptest.NewRequest(http.MethodPost, "/v1/replies", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	return r
}

func TestReplyEndpointPassesTextAndLevel(t *testing.T) {
	for _, tc := range []struct{ level, want string }{{"", "simple"}, {`"advanced"`, "advanced"}} {
		t.Run(tc.want, func(t *testing.T) {
			fake := &fakeAI{reply: "Nice!", transcript: "My topic"}
			body := `{"history":[{"role":"user","text":"Earlier"}],"transcript":" My topic ","level":` + tc.level + `}`
			if tc.level == "" {
				body = `{"history":[{"role":"user","text":"Earlier"}],"transcript":" My topic "}`
			}
			rr := httptest.NewRecorder()
			newReplyHandler(fake).ServeHTTP(rr, replyRequestForTest(body))
			if rr.Code != http.StatusOK || fake.level != tc.want || fake.partnerID != "teacher" {
				t.Fatalf("status=%d level=%q partner=%q body=%s", rr.Code, fake.level, fake.partnerID, rr.Body.String())
			}
			if len(fake.calls) != 1 || fake.calls[0] != "reply" || len(fake.history) != 1 || fake.history[0].Text != "Earlier" {
				t.Fatalf("calls=%v history=%+v", fake.calls, fake.history)
			}
			var result map[string]string
			if err := json.Unmarshal(rr.Body.Bytes(), &result); err != nil || result["reply"] != "Nice!" {
				t.Fatalf("response=%s err=%v", rr.Body.String(), err)
			}
		})
	}
}

func TestReplyEndpointRejectsInvalidInputBeforeGeneration(t *testing.T) {
	for _, body := range []string{
		`{"history":[],"transcript":" "}`,
		`{"history":[{"role":"buddy","text":"out of order"}],"transcript":"hi"}`,
		`{"history":[],"transcript":"hi","level":"expert"}`,
		`{"history":[],"transcript":"hi","extra":true}`,
	} {
		t.Run(body, func(t *testing.T) {
			fake := &fakeAI{reply: "should not be used"}
			rr := httptest.NewRecorder()
			newReplyHandler(fake).ServeHTTP(rr, replyRequestForTest(body))
			if rr.Code != http.StatusBadRequest || len(fake.calls) != 0 {
				t.Fatalf("status=%d calls=%v body=%s", rr.Code, fake.calls, rr.Body.String())
			}
		})
	}
}

func TestReplyEndpointRejectsUnknownPartner(t *testing.T) {
	fake := &fakeAI{reply: "should not be used"}
	rr := httptest.NewRecorder()
	newReplyHandler(fake).ServeHTTP(rr, replyRequestForTest(`{"history":[],"transcript":"Hi","partner_id":"untrusted prompt"}`))
	if rr.Code != http.StatusBadRequest || !bytes.Contains(rr.Body.Bytes(), []byte(`"code":"invalid_partner"`)) || len(fake.calls) != 0 {
		t.Fatalf("status=%d calls=%v body=%s", rr.Code, fake.calls, rr.Body.String())
	}
}

func TestReplyEndpointAcceptsKnownPartnerAndPreservesHistory(t *testing.T) {
	fake := &fakeAI{reply: "What would you like?", transcript: "Coffee"}
	body := `{"history":[{"role":"user","text":"Earlier"}],"transcript":"Coffee","partner_id":"barista"}`
	rr := httptest.NewRecorder()
	newReplyHandler(fake).ServeHTTP(rr, replyRequestForTest(body))
	if rr.Code != http.StatusOK || fake.partnerID != "barista" {
		t.Fatalf("status=%d partner=%q body=%s", rr.Code, fake.partnerID, rr.Body.String())
	}
	if len(fake.history) != 1 || fake.history[0] != (DialogueMessage{Role: "user", Text: "Earlier"}) {
		t.Fatalf("history changed: %+v", fake.history)
	}
}

func TestReplyEndpointMapsGenerationError(t *testing.T) {
	fake := &fakeAI{err: context.DeadlineExceeded, transcript: "Hi"}
	rr := httptest.NewRecorder()
	newReplyHandler(fake).ServeHTTP(rr, replyRequestForTest(`{"history":[],"transcript":"Hi","level":"simple"}`))
	if rr.Code != http.StatusGatewayTimeout || !bytes.Contains(rr.Body.Bytes(), []byte(`"code":"timeout"`)) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
}
