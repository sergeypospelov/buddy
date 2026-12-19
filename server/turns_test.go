package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"strings"
	"testing"
)

type fakeAI struct {
	audio             []byte
	history           []DialogueMessage
	transcript, reply string
	level, partnerID  string
	calls             []string
	err               error
}

func (f *fakeAI) Transcribe(_ context.Context, audio []byte) (string, error) {
	f.calls = append(f.calls, "transcribe")
	f.audio = append([]byte(nil), audio...)
	return f.transcript, f.err
}
func (f *fakeAI) Reply(_ context.Context, history []DialogueMessage, transcript, level, partnerID string) (string, error) {
	f.calls = append(f.calls, "reply")
	f.history = append([]DialogueMessage(nil), history...)
	f.level = level
	f.partnerID = partnerID
	if f.err != nil {
		return "", f.err
	}
	if transcript != strings.TrimSpace(f.transcript) {
		return "", errors.New("wrong transcript")
	}
	return f.reply, nil
}

func turnRequest(t *testing.T, audio []byte, history string, contentType string) *http.Request {
	return buildTurnRequest(t, audio, history, "", contentType)
}

func turnRequestWithLevel(t *testing.T, audio []byte, history, level string) *http.Request {
	return buildTurnRequest(t, audio, history, level, "multipart/form-data")
}

func turnRequestWithPartner(t *testing.T, audio []byte, history, partnerID string) *http.Request {
	return buildTurnRequestWithPartner(t, audio, history, "", partnerID, "multipart/form-data")
}

func buildTurnRequest(t *testing.T, audio []byte, history, level, contentType string) *http.Request {
	return buildTurnRequestWithPartner(t, audio, history, level, "", contentType)
}

func buildTurnRequestWithPartner(t *testing.T, audio []byte, history, level, partnerID, contentType string) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, err := mw.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	if err != nil {
		t.Fatal(err)
	}
	part.Write(audio)
	mw.WriteField("history", history)
	if level != "" {
		mw.WriteField("level", level)
	}
	if partnerID != "" {
		mw.WriteField("partner_id", partnerID)
	}
	mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/v1/turns", &body)
	req.Header.Set("Content-Type", contentType+"; boundary="+mw.Boundary())
	return req
}

func TestTurnRoutesReplyToRequestedConversationPartner(t *testing.T) {
	fake := &fakeAI{transcript: "Let's practise ordering coffee", reply: "What would you like?"}
	recorder := httptest.NewRecorder()
	newTurnHandler(fake).ServeHTTP(recorder, turnRequestWithPartner(t, []byte("audio"), `[]`, "barista"))
	if recorder.Code != http.StatusOK || fake.partnerID != "barista" {
		t.Fatalf("status=%d partner=%q body=%s", recorder.Code, fake.partnerID, recorder.Body.String())
	}
	bad := httptest.NewRecorder()
	newTurnHandler(fake).ServeHTTP(bad, turnRequestWithPartner(t, []byte("audio"), `[]`, "unknown"))
	if bad.Code != http.StatusBadRequest || !strings.Contains(bad.Body.String(), `"code":"invalid_partner"`) {
		t.Fatalf("invalid partner status=%d body=%s", bad.Code, bad.Body.String())
	}
}

func TestTurnSuccessIsolationAndOrder(t *testing.T) {
	fake := &fakeAI{transcript: " hello ", reply: "Hi there"}
	req := turnRequest(t, []byte("current-audio"), `[{"role":"user","text":"Earlier"},{"role":"buddy","text":"Tell me more"}]`, "multipart/form-data")
	rr := httptest.NewRecorder()
	newTurnHandler(fake).ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	var got map[string]string
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got["transcript"] != "hello" || got["reply"] != "Hi there" {
		t.Fatalf("response=%v", got)
	}
	if string(fake.audio) != "current-audio" || len(fake.history) != 2 || fake.calls[0] != "transcribe" || fake.calls[1] != "reply" {
		t.Fatalf("fake=%+v", fake)
	}
	if fake.level != "simple" || fake.partnerID != "teacher" {
		t.Fatalf("level=%q partner=%q, want default simple and teacher", fake.level, fake.partnerID)
	}
}

func TestTurnPassesSpeechLevelWithoutChangingHistory(t *testing.T) {
	for _, level := range []string{"simple", "advanced"} {
		t.Run(level, func(t *testing.T) {
			fake := &fakeAI{transcript: "hello", reply: "Hi"}
			req := turnRequestWithLevel(t, []byte("audio"), `[{"role":"user","text":"Earlier"}]`, level)
			rr := httptest.NewRecorder()
			newTurnHandler(fake).ServeHTTP(rr, req)
			if rr.Code != http.StatusOK || fake.level != level {
				t.Fatalf("status=%d level=%q body=%s", rr.Code, fake.level, rr.Body.String())
			}
			if len(fake.history) != 1 || fake.history[0].Text != "Earlier" {
				t.Fatalf("history changed: %+v", fake.history)
			}
		})
	}
}

func TestTurnRejectsUnknownSpeechLevel(t *testing.T) {
	fake := &fakeAI{transcript: "hello", reply: "Hi"}
	rr := httptest.NewRecorder()
	newTurnHandler(fake).ServeHTTP(rr, turnRequestWithLevel(t, []byte("audio"), `[]`, "expert"))
	if rr.Code != http.StatusBadRequest || !strings.Contains(rr.Body.String(), `"code":"invalid_level"`) || len(fake.calls) != 0 {
		t.Fatalf("status=%d calls=%v body=%s", rr.Code, fake.calls, rr.Body.String())
	}
}

func TestTurnRejectsBeforeAI(t *testing.T) {
	for _, tc := range []struct {
		name, history, code string
		audio               []byte
		status              int
	}{
		{"missing audio", `[]`, "invalid_request", nil, 400},
		{"bad history", `[{"role":"buddy","text":"out of order"}]`, "invalid_request", []byte("x"), 400},
		{"audio limit", `[]`, "audio_too_large", bytes.Repeat([]byte("x"), maxTurnAudio+1), 413},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{transcript: "x", reply: "y"}
			req := turnRequest(t, tc.audio, tc.history, "multipart/form-data")
			rr := httptest.NewRecorder()
			newTurnHandler(fake).ServeHTTP(rr, req)
			if rr.Code != tc.status {
				t.Fatalf("status=%d", rr.Code)
			}
			var got map[string]string
			json.Unmarshal(rr.Body.Bytes(), &got)
			if got["code"] != tc.code || len(fake.calls) != 0 {
				t.Fatalf("code=%v calls=%v", got, fake.calls)
			}
		})
	}
}

func TestTurnUnsupportedAndEmptyTranscript(t *testing.T) {
	fake := &fakeAI{transcript: "   ", reply: "never"}
	req := turnRequest(t, []byte("x"), `[]`, "multipart/form-data")
	req.Body = httptest.NewRequest(http.MethodPost, "/v1/turns", bytes.NewReader([]byte("not multipart"))).Body
	rr := httptest.NewRecorder()
	newTurnHandler(fake).ServeHTTP(rr, req)
	if rr.Code != 400 || len(fake.calls) != 0 {
		t.Fatalf("malformed status=%d calls=%v", rr.Code, fake.calls)
	}

	var b bytes.Buffer
	mw := multipart.NewWriter(&b)
	p, _ := mw.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	p.Write([]byte("x"))
	mw.WriteField("history", `[]`)
	mw.Close()
	req = httptest.NewRequest(http.MethodPost, "/v1/turns", &b)
	req.Header.Set("Content-Type", "multipart/form-data; boundary="+mw.Boundary())
	rr = httptest.NewRecorder()
	newTurnHandler(fake).ServeHTTP(rr, req)
	if rr.Code != 422 || len(fake.calls) != 1 || fake.calls[0] != "transcribe" {
		t.Fatalf("empty status=%d calls=%v", rr.Code, fake.calls)
	}
}

func textHeader(name, filename, contentType string) textproto.MIMEHeader {
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", "form-data; name=\""+name+"\"; filename=\""+filename+"\"")
	h.Set("Content-Type", contentType)
	return h
}
