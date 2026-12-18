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
	level, persona    string
	calls             []string
	err               error
}

func (f *fakeAI) Transcribe(_ context.Context, audio []byte) (string, error) {
	f.calls = append(f.calls, "transcribe")
	f.audio = append([]byte(nil), audio...)
	return f.transcript, f.err
}
func (f *fakeAI) Reply(_ context.Context, history []DialogueMessage, transcript, level, persona string) (string, error) {
	f.calls = append(f.calls, "reply")
	f.history = append([]DialogueMessage(nil), history...)
	f.level = level
	f.persona = persona
	if f.err != nil {
		return "", f.err
	}
	if transcript != strings.TrimSpace(f.transcript) {
		return "", errors.New("wrong transcript")
	}
	return f.reply, nil
}

func turnRequest(t *testing.T, audio []byte, history string, contentType string) *http.Request {
	t.Helper()
	return turnRequestWith(t, audio, history, contentType)
}

func turnRequestWith(t *testing.T, audio []byte, history string, contentType string, complexity ...string) *http.Request {
	t.Helper()
	return turnRequestFields(t, audio, history, contentType, complexity, nil)
}

func turnRequestFields(t *testing.T, audio []byte, history, contentType string, complexities, personas []string) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, err := mw.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	if err != nil {
		t.Fatal(err)
	}
	part.Write(audio)
	mw.WriteField("history", history)
	for _, value := range complexities {
		mw.WriteField("complexity", value)
	}
	for _, value := range personas {
		mw.WriteField("persona", value)
	}
	mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/v1/turns", &body)
	req.Header.Set("Content-Type", contentType+"; boundary="+mw.Boundary())
	return req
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
	if fake.level != levelSimple {
		t.Fatalf("level=%q, want %q", fake.level, levelSimple)
	}
	if fake.persona != personaBuddy {
		t.Fatalf("persona=%q, want %q", fake.persona, personaBuddy)
	}
}

func TestTurnComplexity(t *testing.T) {
	for _, tc := range []struct {
		name       string
		complexity []string
		wantLevel  string
	}{
		{"simple", []string{"simple"}, levelSimple},
		{"complex", []string{"complex"}, levelComplex},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{transcript: "x", reply: "y"}
			req := turnRequestWith(t, []byte("x"), `[]`, "multipart/form-data", tc.complexity...)
			rr := httptest.NewRecorder()
			newTurnHandler(fake).ServeHTTP(rr, req)
			if rr.Code != http.StatusOK || fake.level != tc.wantLevel {
				t.Fatalf("status=%d level=%q want=%q body=%s", rr.Code, fake.level, tc.wantLevel, rr.Body.String())
			}
		})
	}
}

func TestTurnPersona(t *testing.T) {
	for _, tc := range []struct {
		name, wantLevel, wantPersona string
		complexity, persona          []string
	}{
		{"buddy default", levelSimple, personaBuddy, nil, []string{"buddy"}},
		{"barista", levelSimple, personaBarista, nil, []string{"barista"}},
		{"teacher", levelSimple, personaTeacher, nil, []string{"teacher"}},
		{"complex barista", levelComplex, personaBarista, []string{"complex"}, []string{"barista"}},
		{"simple teacher", levelSimple, personaTeacher, []string{"simple"}, []string{"teacher"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{transcript: "x", reply: "y"}
			req := turnRequestFields(t, []byte("x"), `[]`, "multipart/form-data", tc.complexity, tc.persona)
			rr := httptest.NewRecorder()
			newTurnHandler(fake).ServeHTTP(rr, req)
			if rr.Code != http.StatusOK || fake.level != tc.wantLevel || fake.persona != tc.wantPersona {
				t.Fatalf("status=%d level=%q persona=%q want=%q/%q body=%s", rr.Code, fake.level, fake.persona, tc.wantLevel, tc.wantPersona, rr.Body.String())
			}
		})
	}
}

func TestTurnRejectsBeforeAI(t *testing.T) {
	for _, tc := range []struct {
		name, history, code string
		audio               []byte
		complexity          []string
		persona             []string
		status              int
	}{
		{"missing audio", `[]`, "invalid_request", nil, nil, nil, 400},
		{"bad history", `[{"role":"buddy","text":"out of order"}]`, "invalid_request", []byte("x"), nil, nil, 400},
		{"audio limit", `[]`, "audio_too_large", bytes.Repeat([]byte("x"), maxTurnAudio+1), nil, nil, 413},
		{"empty complexity", `[]`, "invalid_complexity", []byte("x"), []string{""}, nil, 400},
		{"unknown complexity", `[]`, "invalid_complexity", []byte("x"), []string{"expert"}, nil, 400},
		{"duplicate complexity", `[]`, "invalid_request", []byte("x"), []string{"simple", "complex"}, nil, 400},
		{"empty persona", `[]`, "invalid_persona", []byte("x"), nil, []string{""}, 400},
		{"unknown persona", `[]`, "invalid_persona", []byte("x"), nil, []string{"pirate"}, 400},
		{"long persona", `[]`, "invalid_persona", []byte("x"), nil, []string{strings.Repeat("a", maxPersona+1)}, 400},
		{"duplicate persona", `[]`, "invalid_request", []byte("x"), nil, []string{"barista", "teacher"}, 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{transcript: "x", reply: "y"}
			req := turnRequestFields(t, tc.audio, tc.history, "multipart/form-data", tc.complexity, tc.persona)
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
