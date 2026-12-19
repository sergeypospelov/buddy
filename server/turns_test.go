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
	difficulty        speechDifficulty
	partner           conversationPartner
	audio             []byte
	history           []DialogueMessage
	transcript, reply string
	calls             []string
	err               error
}

func (f *fakeAI) Transcribe(_ context.Context, audio []byte) (transcription, error) {
	f.calls = append(f.calls, "transcribe")
	f.audio = append([]byte(nil), audio...)
	return transcription{Text: f.transcript}, f.err
}
func (f *fakeAI) Reply(_ context.Context, history []DialogueMessage, transcript string, options turnOptions) (string, error) {
	f.calls = append(f.calls, "reply")
	f.difficulty = options.difficulty
	f.partner = options.partner
	f.history = append([]DialogueMessage(nil), history...)
	if f.err != nil {
		return "", f.err
	}
	if transcript != strings.TrimSpace(f.transcript) {
		return "", errors.New("wrong transcript")
	}
	return f.reply, nil
}

func turnRequest(t *testing.T, audio []byte, history string, contentType string, fields ...[2]string) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, err := mw.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	if err != nil {
		t.Fatal(err)
	}
	part.Write(audio)
	mw.WriteField("history", history)
	for _, field := range fields {
		mw.WriteField(field[0], field[1])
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
	if fake.difficulty != simpleSpeech {
		t.Fatalf("default difficulty = %q", fake.difficulty)
	}
	if fake.partner != buddyPartner {
		t.Fatalf("default partner = %q", fake.partner)
	}
	if string(fake.audio) != "current-audio" || len(fake.history) != 2 || fake.calls[0] != "transcribe" || fake.calls[1] != "reply" {
		t.Fatalf("fake=%+v", fake)
	}
}

func TestTurnDifficulty(t *testing.T) {
	for _, tc := range []struct {
		name   string
		fields [][2]string
		status int
		want   speechDifficulty
	}{
		{"simple", [][2]string{{"difficulty", "simple"}}, http.StatusOK, simpleSpeech},
		{"advanced", [][2]string{{"difficulty", "advanced"}}, http.StatusOK, advancedSpeech},
		{"unknown", [][2]string{{"difficulty", "unknown"}}, http.StatusBadRequest, ""},
		{"duplicate", [][2]string{{"difficulty", "simple"}, {"difficulty", "advanced"}}, http.StatusBadRequest, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{transcript: "x", reply: "y"}
			req := turnRequest(t, []byte("audio"), "[]", "multipart/form-data", tc.fields...)
			rr := httptest.NewRecorder()
			newTurnHandler(fake).ServeHTTP(rr, req)
			if rr.Code != tc.status || fake.difficulty != tc.want {
				t.Fatalf("status=%d difficulty=%q body=%s", rr.Code, fake.difficulty, rr.Body.String())
			}
			if tc.status != http.StatusOK && len(fake.calls) != 0 {
				t.Fatalf("invalid difficulty called AI: %v", fake.calls)
			}
		})
	}
}

func TestTurnPartner(t *testing.T) {
	for _, tc := range []struct {
		name   string
		fields [][2]string
		want   conversationPartner
	}{
		{"Buddy", [][2]string{{"partner", "buddy"}}, buddyPartner},
		{"Alex", [][2]string{{"partner", "alex"}}, alexPartner},
		{"unknown", [][2]string{{"partner", "unknown"}}, ""},
		{"empty", [][2]string{{"partner", ""}}, ""},
		{"duplicate", [][2]string{{"partner", "buddy"}, {"partner", "alex"}}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{transcript: "Hello", reply: "Hi"}
			req := turnRequest(t, []byte("audio"), "[]", "multipart/form-data", tc.fields...)
			response := httptest.NewRecorder()
			newTurnHandler(fake).ServeHTTP(response, req)
			if tc.want == "" {
				if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "invalid_partner") || len(fake.calls) != 0 {
					t.Fatalf("status=%d body=%s calls=%v", response.Code, response.Body, fake.calls)
				}
			} else if response.Code != http.StatusOK || fake.partner != tc.want {
				t.Fatalf("status=%d body=%s partner=%q", response.Code, response.Body, fake.partner)
			}
		})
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
