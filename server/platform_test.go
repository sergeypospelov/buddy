package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/textproto"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type platformFake struct {
	transcript string
	reply      string
	preview    string
	failReply  bool
}

func (f *platformFake) Transcribe(context.Context, []byte) (string, error) {
	return f.transcript, nil
}

func (f *platformFake) TranscribeDetailed(context.Context, []byte) (Transcript, error) {
	return Transcript{Text: f.transcript, Words: []Word{{Text: "hiking", StartMs: 100, EndMs: 340}}}, nil
}

func (f *platformFake) Preview(context.Context, []byte) (string, error) {
	return f.preview, nil
}

func (f *platformFake) Reply(context.Context, []DialogueMessage, string, TurnOptions) (string, error) {
	if f.failReply {
		return "", context.DeadlineExceeded
	}
	return f.reply, nil
}

func (f *platformFake) Topic(context.Context, string) (string, error) {
	return "What did you do last weekend?", nil
}

func (f *platformFake) TopicWithMemories(_ context.Context, _ string, memories []string) (string, error) {
	if len(memories) > 0 {
		return "What do you enjoy most about hiking?", nil
	}
	return "What did you do last weekend?", nil
}

func (f *platformFake) Review(context.Context, []ReviewMessage, []string) (Review, error) {
	value := 81
	return Review{
		Praise: []ReviewNote{{Quote: "I enjoy hiking very much", Explanation: "A natural way to share a hobby."}},
		Corrections: []Correction{{
			MessageIndex: 0, Quote: "hiking very much", Correction: "hiking a lot", Explanation: "“A lot” sounds more natural here.",
			Category: "vocabulary", Word: "hiking", StartMs: 100, EndMs: 340,
		}},
		Scores: []Score{
			{Criterion: "grammar", Value: &value, Evidence: "I enjoy hiking very much", Explanation: "Accurate simple sentence."},
			{Criterion: "tense"}, {Criterion: "vocabulary", Value: &value, Evidence: "hiking", Explanation: "Relevant topic words."},
			{Criterion: "cohesion", Value: &value, Evidence: "I enjoy hiking very much", Explanation: "Direct answer."},
		},
	}, nil
}

func (f *platformFake) Practice(_ context.Context, category, _ string) (string, error) {
	return "Practise " + category + " with one new sentence.", nil
}

func (f *platformFake) PracticeFeedback(_ context.Context, _, answer, _ string) (string, error) {
	return "Good try: " + answer, nil
}

type platformServer struct {
	url   string
	store *Store
	ai    *platformFake
}

func newPlatformServer(t *testing.T) *platformServer {
	t.Helper()
	store, err := NewStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ai := &platformFake{transcript: "I enjoy hiking", reply: "That sounds great!", preview: "I enjoy"}
	srv := httptest.NewServer(newMuxWithAIAndStore(writeWebBuild(t), ai, store))
	t.Cleanup(srv.Close)
	return &platformServer{url: srv.URL, store: store, ai: ai}
}

func authenticate(t *testing.T, server *platformServer, email string) (*http.Client, string) {
	t.Helper()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Jar: jar}
	body := strings.NewReader(`{"email":"` + email + `","name":"Test"}`)
	response, err := client.Post(server.url+"/v1/auth/dev", "application/json", body)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		data, _ := io.ReadAll(response.Body)
		t.Fatalf("dev login status=%d body=%s", response.StatusCode, data)
	}
	var result struct {
		Token string `json:"token"`
		User  User   `json:"user"`
	}
	if err := json.NewDecoder(response.Body).Decode(&result); err != nil {
		t.Fatal(err)
	}
	return client, result.Token
}

func doJSON(t *testing.T, client *http.Client, method, url, token string, body any, target any) int {
	t.Helper()
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(data)
	}
	request, err := http.NewRequest(method, url, reader)
	if err != nil {
		t.Fatal(err)
	}
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	response, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if target != nil {
		json.NewDecoder(response.Body).Decode(target)
	}
	return response.StatusCode
}

func TestDevAuthMeAndSettings(t *testing.T) {
	server := newPlatformServer(t)
	client, token := authenticate(t, server, "alice@example.com")

	var me struct {
		User User `json:"user"`
	}
	if status := doJSON(t, client, http.MethodGet, server.url+"/v1/me", token, nil, &me); status != http.StatusOK {
		t.Fatalf("me status=%d", status)
	}
	if me.User.Email != "alice@example.com" || me.User.Settings.Persona != personaTeacher {
		t.Fatalf("user=%+v", me.User)
	}

	settings := Settings{Persona: personaBarista, Level: levelAdvanced, Memory: true, Voice: true}
	if status := doJSON(t, client, http.MethodPut, server.url+"/v1/me", token, settings, &me); status != http.StatusOK {
		t.Fatalf("put status=%d", status)
	}
	if me.User.Settings.Persona != personaBarista || !me.User.Settings.Memory || !me.User.Settings.Voice {
		t.Fatalf("settings=%+v", me.User.Settings)
	}
	if status := doJSON(t, client, http.MethodGet, server.url+"/v1/conversations", "", nil, nil); status != http.StatusOK {
		t.Fatalf("cookie auth status=%d", status)
	}
}

func conversationForm(t *testing.T, payload string, audio map[string][]byte) (*bytes.Buffer, string) {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	writer.WriteField("conversation", payload)
	for name, data := range audio {
		header := make(textproto.MIMEHeader)
		header.Set("Content-Disposition", `form-data; name="`+name+`"; filename="turn.webm"`)
		header.Set("Content-Type", "audio/webm")
		part, err := writer.CreatePart(header)
		if err != nil {
			t.Fatal(err)
		}
		part.Write(data)
	}
	writer.Close()
	return &body, writer.FormDataContentType()
}

func TestConversationSaveListAudioAndIsolation(t *testing.T) {
	server := newPlatformServer(t)
	alice, aliceToken := authenticate(t, server, "alice@example.com")
	bob, bobToken := authenticate(t, server, "bob@example.com")

	payload := `{"persona":"barista","level":"advanced","messages":[{"role":"user","text":"I enjoy hiking very much","words":[{"text":"hiking","startMs":100,"endMs":340}],"hasAudio":true},{"role":"buddy","text":"That sounds great!"}]}`
	body, contentType := conversationForm(t, payload, map[string][]byte{"audio-0": []byte("original-webm")})
	request, _ := http.NewRequest(http.MethodPost, server.url+"/v1/conversations", body)
	request.Header.Set("Content-Type", contentType)
	request.Header.Set("Authorization", "Bearer "+aliceToken)
	response, err := alice.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		data, _ := io.ReadAll(response.Body)
		t.Fatalf("save status=%d body=%s", response.StatusCode, data)
	}
	var saved struct {
		Conversation Conversation `json:"conversation"`
	}
	json.NewDecoder(response.Body).Decode(&saved)
	if saved.Conversation.ID == "" || !saved.Conversation.Messages[0].HasAudio {
		t.Fatalf("saved=%+v", saved.Conversation)
	}

	var list struct {
		Conversations []ConversationSummary `json:"conversations"`
	}
	doJSON(t, alice, http.MethodGet, server.url+"/v1/conversations", aliceToken, nil, &list)
	if len(list.Conversations) != 1 || list.Conversations[0].Title != "I enjoy hiking very much" {
		t.Fatalf("list=%+v", list)
	}

	audioResponse, err := alice.Get(server.url + "/v1/conversations/" + saved.Conversation.ID + "/audio/0")
	if err != nil {
		t.Fatal(err)
	}
	audio, _ := io.ReadAll(audioResponse.Body)
	audioResponse.Body.Close()
	if audioResponse.StatusCode != http.StatusOK || string(audio) != "original-webm" {
		t.Fatalf("audio status=%d body=%q", audioResponse.StatusCode, audio)
	}

	// Another account cannot read the conversation or its recording even with
	// the direct link.
	var ignored map[string]any
	if status := doJSON(t, bob, http.MethodGet, server.url+"/v1/conversations/"+saved.Conversation.ID, bobToken, nil, &ignored); status != http.StatusNotFound {
		t.Fatalf("bob get status=%d", status)
	}
	bobAudio, _ := bob.Get(server.url + "/v1/conversations/" + saved.Conversation.ID + "/audio/0")
	bobAudio.Body.Close()
	if bobAudio.StatusCode != http.StatusNotFound {
		t.Fatalf("bob audio status=%d", bobAudio.StatusCode)
	}

	var ignoredResponse any
	if status := doJSON(t, alice, http.MethodDelete, server.url+"/v1/conversations/"+saved.Conversation.ID, aliceToken, nil, &ignoredResponse); status != http.StatusNoContent {
		t.Fatalf("delete status=%d", status)
	}
	deletedAudio, _ := alice.Get(server.url + "/v1/conversations/" + saved.Conversation.ID + "/audio/0")
	deletedAudio.Body.Close()
	if deletedAudio.StatusCode != http.StatusNotFound {
		t.Fatalf("deleted audio status=%d", deletedAudio.StatusCode)
	}
	if _, found := server.store.GetConversation(saved.Conversation.OwnerID, saved.Conversation.ID); found {
		t.Fatal("conversation still present after delete")
	}
}

func TestMemoryReviewStatsAndPractice(t *testing.T) {
	server := newPlatformServer(t)
	client, token := authenticate(t, server, "alice@example.com")
	var me struct {
		User User `json:"user"`
	}
	doJSON(t, client, http.MethodPut, server.url+"/v1/me", token, Settings{Persona: personaTeacher, Level: levelSimple, Memory: true}, &me)

	// A successful turn extracts only the explicitly stated hobby.
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, _ := writer.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	part.Write([]byte("audio"))
	writer.WriteField("history", `[]`)
	writer.Close()
	turnRequest, _ := http.NewRequest(http.MethodPost, server.url+"/v1/turns", &body)
	turnRequest.Header.Set("Content-Type", writer.FormDataContentType())
	turnRequest.Header.Set("Authorization", "Bearer "+token)
	turnResponse, err := client.Do(turnRequest)
	if err != nil {
		t.Fatal(err)
	}
	turnResponse.Body.Close()
	if turnResponse.StatusCode != http.StatusOK {
		t.Fatalf("turn status=%d", turnResponse.StatusCode)
	}

	var memories struct {
		Memories []Fact `json:"memories"`
	}
	doJSON(t, client, http.MethodGet, server.url+"/v1/memories", token, nil, &memories)
	if len(memories.Memories) != 1 || !strings.Contains(strings.ToLower(memories.Memories[0].Text), "hiking") {
		t.Fatalf("memories=%+v", memories)
	}

	topicBody := map[string]any{"previous": "", "memories": []string{"I enjoy hiking"}}
	var topic struct {
		Question string `json:"question"`
	}
	doJSON(t, client, http.MethodPost, server.url+"/v1/topics", token, topicBody, &topic)
	if topic.Question != "What do you enjoy most about hiking?" {
		t.Fatalf("topic=%q", topic.Question)
	}

	payload := `{"messages":[{"role":"user","text":"I enjoy hiking very much","words":[{"text":"hiking","startMs":100,"endMs":340}]},{"role":"buddy","text":"That sounds great!"}]}`
	conversationBody, contentType := conversationForm(t, payload, nil)
	request, _ := http.NewRequest(http.MethodPost, server.url+"/v1/conversations", conversationBody)
	request.Header.Set("Content-Type", contentType)
	request.Header.Set("Authorization", "Bearer "+token)
	saveResponse, _ := client.Do(request)
	var saved struct {
		Conversation Conversation `json:"conversation"`
	}
	json.NewDecoder(saveResponse.Body).Decode(&saved)
	saveResponse.Body.Close()

	var reviewed struct {
		Review Review `json:"review"`
	}
	if status := doJSON(t, client, http.MethodPost, server.url+"/v1/conversations/"+saved.Conversation.ID+"/review", token, nil, &reviewed); status != http.StatusOK {
		t.Fatalf("review status=%d", status)
	}
	if len(reviewed.Review.Corrections) != 1 || reviewed.Review.Corrections[0].StartMs != 100 {
		t.Fatalf("review=%+v", reviewed.Review)
	}
	if len(reviewed.Review.Scores) != 4 {
		t.Fatalf("scores=%+v", reviewed.Review.Scores)
	}

	var stats struct {
		Stats Stats `json:"stats"`
	}
	doJSON(t, client, http.MethodGet, server.url+"/v1/stats", token, nil, &stats)
	if stats.Stats.Conversations != 1 || stats.Stats.TotalWords != 5 || len(stats.Stats.Categories) != 1 {
		t.Fatalf("stats=%+v", stats.Stats)
	}
	if stats.Stats.Categories[0].Per100Words != 20 {
		t.Fatalf("rate=%v", stats.Stats.Categories[0].Per100Words)
	}

	var practice struct {
		Prompt string `json:"prompt"`
	}
	doJSON(t, client, http.MethodPost, server.url+"/v1/practice", token, map[string]string{"category": "vocabulary", "quote": "hiking very much"}, &practice)
	if practice.Prompt == "" {
		t.Fatal("empty practice prompt")
	}
	var feedback struct {
		Feedback string `json:"feedback"`
	}
	doJSON(t, client, http.MethodPost, server.url+"/v1/practice/feedback", token, map[string]string{"category": "vocabulary", "exercise": practice.Prompt, "answer": "I hike on Sundays."}, &feedback)
	if !strings.Contains(feedback.Feedback, "I hike on Sundays.") {
		t.Fatalf("feedback=%q", feedback.Feedback)
	}
}

func TestPreviewAndAuthRequired(t *testing.T) {
	server := newPlatformServer(t)
	request, _ := http.NewRequest(http.MethodPost, server.url+"/v1/conversations", strings.NewReader("{}"))
	request.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusUnauthorized {
		t.Fatalf("anonymous conversations status=%d", response.StatusCode)
	}

	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, _ := writer.CreatePart(textHeader("audio", "draft.webm", "audio/webm"))
	part.Write([]byte("partial-audio"))
	writer.Close()
	previewRequest, _ := http.NewRequest(http.MethodPost, server.url+"/v1/preview", &body)
	previewRequest.Header.Set("Content-Type", writer.FormDataContentType())
	previewResponse, err := http.DefaultClient.Do(previewRequest)
	if err != nil {
		t.Fatal(err)
	}
	defer previewResponse.Body.Close()
	var preview struct {
		Text string `json:"text"`
	}
	json.NewDecoder(previewResponse.Body).Decode(&preview)
	if previewResponse.StatusCode != http.StatusOK || preview.Text != "I enjoy" {
		t.Fatalf("preview status=%d body=%+v", previewResponse.StatusCode, preview)
	}
}

func TestWordIntervalUsesQuoteContext(t *testing.T) {
	text := "I like hiking and hiking is fun"
	words := make([]Word, 0)
	for index, field := range strings.Fields(text) {
		words = append(words, Word{Text: field, StartMs: index * 100, EndMs: index*100 + 80})
	}
	message := ReviewMessage{Text: text, Words: words}
	start, end := wordInterval(message, "hiking is fun", "hiking")
	if start != 400 || end != 480 {
		t.Fatalf("interval=%d-%d, want second occurrence 400-480", start, end)
	}
	start, end = wordInterval(message, "like hiking", "hiking")
	if start != 200 || end != 280 {
		t.Fatalf("interval=%d-%d, want first occurrence 200-280", start, end)
	}
}

func TestSanitizeReviewRequiresEvidenceForScores(t *testing.T) {
	value := 120
	review := sanitizeReview(Review{
		Corrections: []Correction{},
		Scores: []Score{
			{Criterion: "grammar", Value: &value, Evidence: "I enjoy hiking very much", Explanation: "Accurate."},
			{Criterion: "tense", Value: &value, Evidence: "invented phrase", Explanation: "Not in dialogue."},
			{Criterion: "vocabulary", Value: &value, Evidence: "hiking", Explanation: " "},
			{Criterion: "cohesion"},
		},
	}, []ReviewMessage{{Role: "user", Text: "I enjoy hiking very much"}})
	if len(review.Scores) != 4 {
		t.Fatalf("scores=%+v", review.Scores)
	}
	if review.Scores[0].Value == nil || *review.Scores[0].Value != 100 {
		t.Fatalf("valid score=%+v", review.Scores[0])
	}
	for _, score := range review.Scores[1:] {
		if score.Value != nil || score.Evidence != "" || score.Explanation != "" {
			t.Fatalf("score without evidence should be empty: %+v", score)
		}
	}
}

func TestReplyFailureKeepsTranscript(t *testing.T) {
	server := newPlatformServer(t)
	server.ai.failReply = true
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, _ := writer.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	part.Write([]byte("audio"))
	writer.WriteField("history", `[]`)
	writer.Close()
	request, _ := http.NewRequest(http.MethodPost, server.url+"/v1/turns", &body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusGatewayTimeout {
		t.Fatalf("status=%d", response.StatusCode)
	}
	var failure struct {
		Code       string `json:"code"`
		Transcript string `json:"transcript"`
	}
	json.NewDecoder(response.Body).Decode(&failure)
	if failure.Transcript != "I enjoy hiking" {
		t.Fatalf("failure=%+v", failure)
	}
}

func TestStatsAggregatesReviewedConversationsPerAccount(t *testing.T) {
	store, err := NewStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	alice := store.UpsertUser("alice@example.com", "Alice", "")
	bob := store.UpsertUser("bob@example.com", "Bob", "")
	save := func(owner, text, category string) *Conversation {
		conversation, err := store.SaveConversation(owner, &Conversation{
			Messages: []StoredMessage{{Role: "user", Text: text}, {Role: "buddy", Text: "Nice."}},
			Review: &Review{
				Praise: []ReviewNote{}, Corrections: []Correction{{MessageIndex: 0, Quote: text, Correction: "x", Explanation: "y", Category: category}},
				Scores: []Score{{Criterion: "grammar"}, {Criterion: "tense"}, {Criterion: "vocabulary"}, {Criterion: "cohesion"}},
			},
		}, nil)
		if err != nil {
			t.Fatal(err)
		}
		return conversation
	}
	first := save(alice.ID, "I like to practice English", "grammar")
	second := save(alice.ID, "I like to practice English", "grammar")
	save(bob.ID, "I like to practice English", "grammar")

	stats := store.Stats(alice.ID)
	if stats.Conversations != 2 || stats.TotalWords != 10 || len(stats.Categories) != 1 {
		t.Fatalf("alice stats=%+v", stats)
	}
	category := stats.Categories[0]
	if category.Count != 2 || category.Per100Words != 20 || len(category.Sources) != 2 {
		t.Fatalf("category=%+v", category)
	}
	if category.Sources[0].ConversationID != first.ID && category.Sources[0].ConversationID != second.ID {
		t.Fatalf("unexpected source=%+v", category.Sources[0])
	}
	if bobStats := store.Stats(bob.ID); bobStats.Conversations != 1 || bobStats.TotalWords != 5 {
		t.Fatalf("bob stats=%+v", bobStats)
	}
}

func TestStorePersistsAcrossRestart(t *testing.T) {
	dir := t.TempDir()
	store, err := NewStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	user := store.UpsertUser("alice@example.com", "Alice", "")
	conversation, err := store.SaveConversation(user.ID, &Conversation{Messages: []StoredMessage{
		{Role: "user", Text: "hello", HasAudio: true},
		{Role: "buddy", Text: "hi"},
	}}, map[int][]byte{0: []byte("webm")})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "audio", conversation.ID, "audio-0.webm")); err != nil {
		t.Fatal(err)
	}
	reopened, err := NewStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	loaded, found := reopened.GetConversation(user.ID, conversation.ID)
	if !found || len(loaded.Messages) != 2 || !loaded.Messages[0].HasAudio {
		t.Fatalf("loaded=%+v found=%v", loaded, found)
	}
}

func TestSessionsPersistAcrossRestartAndLogout(t *testing.T) {
	dir := t.TempDir()
	store, err := NewStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	user := store.UpsertUser("alice@example.com", "Alice", "")
	token := store.CreateSession(user.ID)
	if store.UserByToken(token) == nil {
		t.Fatal("session not active in memory")
	}

	reopened, err := NewStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.UserByToken(token); got == nil || got.ID != user.ID {
		t.Fatalf("session after restart = %+v", got)
	}

	reopened.DeleteSession(token)
	if reopened.UserByToken(token) != nil {
		t.Fatal("deleted session still active")
	}
	afterDelete, err := NewStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got := afterDelete.UserByToken(token); got != nil {
		t.Fatalf("deleted session came back after restart: %+v", got)
	}
}

func TestDevAuthAvailabilityModes(t *testing.T) {
	request := func(remote string) *http.Request {
		r := httptest.NewRequest(http.MethodGet, "/v1/auth/providers", nil)
		r.RemoteAddr = remote
		return r
	}
	t.Run("default allows direct loopback only", func(t *testing.T) {
		t.Setenv("BUDDY_DEV_AUTH", "")
		if !devAuthAvailable(request("127.0.0.1:1234")) {
			t.Fatal("direct IPv4 loopback must be allowed")
		}
		if !devAuthAvailable(request("[::1]:1234")) {
			t.Fatal("direct IPv6 loopback must be allowed")
		}
		if devAuthAvailable(request("192.0.2.10:1234")) {
			t.Fatal("remote address must not be allowed by default")
		}
	})
	t.Run("proxied loopback is not local", func(t *testing.T) {
		t.Setenv("BUDDY_DEV_AUTH", "")
		for name, value := range map[string]string{
			"X-Forwarded-For":   "203.0.113.5",
			"X-Forwarded-Proto": "https",
			"X-Forwarded-Host":  "buddy.example.com",
			"X-Real-IP":         "203.0.113.5",
			"Forwarded":         "for=203.0.113.5",
		} {
			r := request("127.0.0.1:1234")
			r.Header.Set(name, value)
			if devAuthAvailable(r) {
				t.Fatalf("proxy header %s must disable loopback dev auth", name)
			}
		}
	})
	t.Run("explicit override", func(t *testing.T) {
		t.Setenv("BUDDY_DEV_AUTH", "1")
		r := request("192.0.2.10:1234")
		r.Header.Set("X-Forwarded-For", "203.0.113.5")
		if !devAuthAvailable(r) {
			t.Fatal("BUDDY_DEV_AUTH=1 must enable dev auth explicitly")
		}
		t.Setenv("BUDDY_DEV_AUTH", "0")
		if devAuthAvailable(request("127.0.0.1:1234")) {
			t.Fatal("BUDDY_DEV_AUTH=0 must disable dev auth even on loopback")
		}
	})
}

func TestConversationUpdateRejectsForeignAndUnknownIDs(t *testing.T) {
	server := newPlatformServer(t)
	alice, aliceToken := authenticate(t, server, "alice@example.com")
	bob, bobToken := authenticate(t, server, "bob@example.com")

	payload := `{"messages":[{"role":"user","text":"Hello there"},{"role":"buddy","text":"Hi!"}]}`
	body, contentType := conversationForm(t, payload, nil)
	request, _ := http.NewRequest(http.MethodPost, server.url+"/v1/conversations", body)
	request.Header.Set("Content-Type", contentType)
	request.Header.Set("Authorization", "Bearer "+aliceToken)
	response, err := alice.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	var saved struct {
		Conversation Conversation `json:"conversation"`
	}
	json.NewDecoder(response.Body).Decode(&saved)
	response.Body.Close()
	if response.StatusCode != http.StatusOK || !validID(saved.Conversation.ID) {
		t.Fatalf("create status=%d conversation=%+v", response.StatusCode, saved.Conversation)
	}

	put := func(client *http.Client, token, id, raw string) int {
		body, contentType := conversationForm(t, raw, nil)
		request, _ := http.NewRequest(http.MethodPut, server.url+"/v1/conversations/"+id, body)
		request.Header.Set("Content-Type", contentType)
		request.Header.Set("Authorization", "Bearer "+token)
		res, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		io.Copy(io.Discard, res.Body)
		return res.StatusCode
	}

	changed := `{"messages":[{"role":"user","text":"Changed by Bob"},{"role":"buddy","text":"Hacked"}]}`
	if status := put(bob, bobToken, saved.Conversation.ID, changed); status != http.StatusNotFound {
		t.Fatalf("foreign update status=%d, want 404", status)
	}
	original, found := server.store.GetConversation(saved.Conversation.OwnerID, saved.Conversation.ID)
	if !found || original.Messages[0].Text != "Hello there" {
		t.Fatalf("foreign update changed conversation: %+v", original)
	}

	unknown := strings.Repeat("a", 32)
	if status := put(alice, aliceToken, unknown, payload); status != http.StatusNotFound {
		t.Fatalf("unknown id update status=%d, want 404", status)
	}
	if _, err := os.Stat(filepath.Join(server.store.dir, "conversations", unknown+".json")); !os.IsNotExist(err) {
		t.Fatalf("unknown update created a conversation file: %v", err)
	}
	if status := put(alice, aliceToken, "../escape", payload); status != http.StatusNotFound {
		t.Fatalf("invalid id update status=%d, want 404", status)
	}

	updated := `{"messages":[{"role":"user","text":"Updated"},{"role":"buddy","text":"Still here"}]}`
	if status := put(alice, aliceToken, saved.Conversation.ID, updated); status != http.StatusOK {
		t.Fatalf("owner update status=%d, want 200", status)
	}
}

func TestSaveConversationAudioOwnershipAndRetention(t *testing.T) {
	store, err := NewStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	alice := store.UpsertUser("alice@example.com", "Alice", "")
	bob := store.UpsertUser("bob@example.com", "Bob", "")

	// A bare hasAudio flag without an uploaded recording is not trusted.
	created, err := store.SaveConversation(alice.ID, &Conversation{
		Messages: []StoredMessage{
			{Role: "user", Text: "Hello", HasAudio: true},
			{Role: "buddy", Text: "Hi", HasAudio: true},
		},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if created.Messages[0].HasAudio || created.Messages[1].HasAudio {
		t.Fatalf("invented audio flags survived: %+v", created.Messages)
	}
	if created.Review != nil {
		t.Fatal("new conversation should not have a review")
	}

	// Audio uploaded for a Buddy slot is ignored.
	withAudio, err := store.SaveConversation(alice.ID, &Conversation{
		ID: created.ID,
		Messages: []StoredMessage{
			{Role: "user", Text: "Hello", HasAudio: true},
			{Role: "buddy", Text: "Hi", HasAudio: true},
		},
		Review: &Review{Praise: []ReviewNote{}, Corrections: []Correction{}, Scores: []Score{}},
	}, map[int][]byte{0: []byte("user-audio"), 1: []byte("buddy-audio")})
	if err != nil {
		t.Fatal(err)
	}
	if !withAudio.Messages[0].HasAudio || withAudio.Messages[1].HasAudio {
		t.Fatalf("audio flags after upload: %+v", withAudio.Messages)
	}
	if withAudio.CreatedAt != created.CreatedAt {
		t.Fatalf("createdAt changed on update: %v -> %v", created.CreatedAt, withAudio.CreatedAt)
	}

	// A later save without re-uploading keeps the stored recording and review.
	retained, err := store.SaveConversation(alice.ID, &Conversation{
		ID: created.ID,
		Messages: []StoredMessage{
			{Role: "user", Text: "Hello again", HasAudio: true},
			{Role: "buddy", Text: "Hi again"},
		},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !retained.Messages[0].HasAudio || retained.Review == nil {
		t.Fatalf("retained=%+v", retained)
	}
	if _, found := store.AudioPath(alice.ID, created.ID, 0); !found {
		t.Fatal("retained audio is not readable")
	}

	// Explicitly dropping hasAudio removes the file; foreign updates fail.
	dropped, err := store.SaveConversation(alice.ID, &Conversation{
		ID: created.ID,
		Messages: []StoredMessage{
			{Role: "user", Text: "No audio now"},
			{Role: "buddy", Text: "Okay"},
		},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if dropped.Messages[0].HasAudio {
		t.Fatal("audio flag should be cleared")
	}
	if _, found := store.AudioPath(alice.ID, created.ID, 0); found {
		t.Fatal("dropped audio file is still readable")
	}
	if _, err := store.SaveConversation(bob.ID, &Conversation{ID: created.ID, Messages: []StoredMessage{{Role: "user", Text: "Mine"}}}, nil); !errors.Is(err, errConversationNotFound) {
		t.Fatalf("foreign update error=%v", err)
	}
	if _, err := store.SaveConversation(alice.ID, &Conversation{ID: "../bad", Messages: []StoredMessage{{Role: "user", Text: "Mine"}}}, nil); !errors.Is(err, errConversationInvalidID) {
		t.Fatalf("invalid id error=%v", err)
	}
}

func TestOAuthStateRequiresMatchingBrowserCookie(t *testing.T) {
	t.Setenv("GOOGLE_CLIENT_ID", "client-id")
	t.Setenv("GOOGLE_CLIENT_SECRET", "client-secret")
	server := newPlatformServer(t)

	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	start, err := client.Get(server.url + "/v1/auth/google/start")
	if err != nil {
		t.Fatal(err)
	}
	start.Body.Close()
	if start.StatusCode != http.StatusFound {
		t.Fatalf("start status=%d", start.StatusCode)
	}
	location, err := url.Parse(start.Header.Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	state := location.Query().Get("state")
	if state == "" {
		t.Fatal("missing state in Google redirect")
	}
	stateCookie := ""
	for _, cookie := range start.Cookies() {
		if cookie.Name == oauthStateCookie {
			stateCookie = cookie.Value
		}
	}
	if stateCookie != state {
		t.Fatalf("state cookie=%q state=%q", stateCookie, state)
	}

	callback := func(stateValue, cookieValue, code string) int {
		values := url.Values{"state": {stateValue}, "code": {code}}
		request, _ := http.NewRequest(http.MethodGet, server.url+"/v1/auth/google/callback?"+values.Encode(), nil)
		if cookieValue != "" {
			request.AddCookie(&http.Cookie{Name: oauthStateCookie, Value: cookieValue})
		}
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		io.Copy(io.Discard, response.Body)
		return response.StatusCode
	}
	if status := callback(state, "", "code"); status != http.StatusBadRequest {
		t.Fatalf("callback without state cookie status=%d, want 400", status)
	}
	if status := callback(state, "other", "code"); status != http.StatusBadRequest {
		t.Fatalf("callback with wrong state cookie status=%d, want 400", status)
	}
	// A rejected callback must not consume the legitimate state.
	googleStates.Lock()
	_, stillPresent := googleStates.items[state]
	googleStates.Unlock()
	if !stillPresent {
		t.Fatal("state was consumed by a callback without the browser cookie")
	}
	googleStates.Lock()
	delete(googleStates.items, state)
	googleStates.Unlock()
}
