package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type workspaceFixture struct {
	mu            sync.Mutex
	conversations map[string]map[string]SavedConversation
	audio         map[string]string
	memory        map[string]MemoryState
	reviews       map[string]map[string]ConversationReview
}

func newWorkspaceFixture() *workspaceFixture {
	return &workspaceFixture{conversations: map[string]map[string]SavedConversation{}, audio: map[string]string{}, memory: map[string]MemoryState{}, reviews: map[string]map[string]ConversationReview{}}
}
func (f *workspaceFixture) CreateSavedConversation(_ context.Context, owner, title string, input []NewSavedMessage) (SavedConversation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	id, _ := newAccountID()
	c := SavedConversation{ID: id, Title: title, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	for i, m := range input {
		mid, _ := newAccountID()
		c.Messages = append(c.Messages, SavedMessage{ID: mid, Role: m.Role, Text: m.Text, Sequence: int64(i + 1), HasAudio: m.AudioKey != "", AudioKey: m.AudioKey, AudioType: m.AudioType})
	}
	if f.conversations[owner] == nil {
		f.conversations[owner] = map[string]SavedConversation{}
	}
	f.conversations[owner][id] = c
	return c, nil
}
func (f *workspaceFixture) ListSavedConversations(_ context.Context, owner string) ([]SavedConversation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []SavedConversation{}
	for _, c := range f.conversations[owner] {
		c.Messages = nil
		out = append(out, c)
	}
	return out, nil
}
func (f *workspaceFixture) GetSavedConversation(_ context.Context, owner, id string) (SavedConversation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.conversations[owner][id]
	if !ok {
		return c, errPrivateResourceNotFound
	}
	return c, nil
}
func (f *workspaceFixture) AppendSavedTurn(_ context.Context, owner, id, transcript, reply, key, contentType, partner string) ([]SavedMessage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.conversations[owner][id]
	if !ok {
		return nil, errPrivateResourceNotFound
	}
	n := int64(len(c.Messages))
	u, _ := newAccountID()
	b, _ := newAccountID()
	c.Messages = append(c.Messages, SavedMessage{ID: u, Role: "user", Text: transcript, Sequence: n + 1, HasAudio: true, AudioKey: key, AudioType: contentType}, SavedMessage{ID: b, Role: "buddy", Text: reply, Sequence: n + 2})
	f.conversations[owner][id] = c
	return c.Messages[n:], nil
}
func (f *workspaceFixture) SavedAudio(_ context.Context, owner, id, message string) (string, string, error) {
	c, ok := f.conversations[owner][id]
	if !ok {
		return "", "", errPrivateResourceNotFound
	}
	for _, m := range c.Messages {
		if m.ID == message && m.Role == "user" && m.AudioKey != "" {
			return m.AudioKey, m.AudioType, nil
		}
	}
	return "", "", errPrivateResourceNotFound
}
func (f *workspaceFixture) DeleteSavedConversation(_ context.Context, owner, id string) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.conversations[owner][id]
	if !ok {
		return nil, errPrivateResourceNotFound
	}
	delete(f.conversations[owner], id)
	keys := []string{}
	for _, m := range c.Messages {
		if m.AudioKey != "" {
			keys = append(keys, m.AudioKey)
		}
	}
	return keys, nil
}
func (f *workspaceFixture) SetMemoryEnabled(_ context.Context, owner string, enabled bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	m := f.memory[owner]
	m.Enabled = enabled
	if m.Facts == nil {
		m.Facts = []MemoryFact{}
	}
	f.memory[owner] = m
	return nil
}
func (f *workspaceFixture) Memory(_ context.Context, owner string) (MemoryState, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	m := f.memory[owner]
	if m.Facts == nil {
		m.Facts = []MemoryFact{}
	}
	return m, nil
}
func (f *workspaceFixture) UpsertMemoryFact(_ context.Context, owner, value, quote, source string) (MemoryFact, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	m := f.memory[owner]
	for i, v := range m.Facts {
		if v.Value == value {
			m.Facts[i].SourceQuote = quote
			f.memory[owner] = m
			return m.Facts[i], nil
		}
	}
	id, _ := newAccountID()
	v := MemoryFact{ID: id, Value: value, SourceQuote: quote}
	m.Facts = append(m.Facts, v)
	f.memory[owner] = m
	return v, nil
}
func (f *workspaceFixture) UpdateMemoryFact(_ context.Context, owner, id, value string) (MemoryFact, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	m := f.memory[owner]
	for i, v := range m.Facts {
		if v.ID == id {
			m.Facts[i].Value = value
			f.memory[owner] = m
			return m.Facts[i], nil
		}
	}
	return MemoryFact{}, errPrivateResourceNotFound
}
func (f *workspaceFixture) DeleteMemoryFact(_ context.Context, owner, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	m := f.memory[owner]
	for i, v := range m.Facts {
		if v.ID == id {
			m.Facts = append(m.Facts[:i], m.Facts[i+1:]...)
			f.memory[owner] = m
			return nil
		}
	}
	return errPrivateResourceNotFound
}
func (f *workspaceFixture) SaveConversationReview(_ context.Context, owner, id string, r ConversationReview) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.reviews[owner] == nil {
		f.reviews[owner] = map[string]ConversationReview{}
	}
	f.reviews[owner][id] = r
	return nil
}
func (f *workspaceFixture) ErrorStatistics(_ context.Context, owner string) ([]ErrorCategoryStatistics, error) {
	return []ErrorCategoryStatistics{}, nil
}
func (f *workspaceFixture) ErrorSources(_ context.Context, owner, category string) ([]ErrorSource, error) {
	return []ErrorSource{}, nil
}

type privateAudioFixture map[string][]byte

func (a privateAudioFixture) Put(_ context.Context, key string, b []byte, typ string) error {
	a[key] = append([]byte(nil), b...)
	return nil
}
func (a privateAudioFixture) Open(_ context.Context, key string) (io.ReadCloser, error) {
	b, ok := a[key]
	if !ok {
		return nil, io.ErrUnexpectedEOF
	}
	return io.NopCloser(strings.NewReader(string(b))), nil
}
func (a privateAudioFixture) Delete(_ context.Context, key string) error { delete(a, key); return nil }

func workspaceTestAuth(t *testing.T, owner string) (*AuthService, *http.Cookie, *http.Cookie) {
	t.Helper()
	accounts := newFakeAccountStore()
	sessionValue, csrf := "session-"+owner, "csrf-"+owner
	now := time.Now()
	accounts.sessions[hashOpaqueToken(sessionValue)] = BuddySession{SessionHash: hashOpaqueToken(sessionValue), CSRFHash: hashOpaqueToken(csrf), AccountID: owner, CreatedAt: now.Add(-time.Minute), ExpiresAt: now.Add(time.Hour)}
	auth := NewAuthService(AuthConfig{PublicOrigin: "https://buddy.example", SessionCookie: defaultSessionCookie, CSRFCookie: defaultCSRFCookie}, accounts, nil)
	return auth, &http.Cookie{Name: defaultSessionCookie, Value: sessionValue}, &http.Cookie{Name: defaultCSRFCookie, Value: csrf}
}

func TestWorkspaceRoutesFailClosedAndIsolateConversationAudioAndMemory(t *testing.T) {
	fixture := newWorkspaceFixture()
	audio := privateAudioFixture{}
	saved, err := fixture.CreateSavedConversation(context.Background(), "account-a", "guitar", []NewSavedMessage{{Role: "user", Text: "I mentioned a guitar.", AudioKey: "audio-a", AudioType: "audio/webm"}, {Role: "buddy", Text: "You mentioned a guitar."}})
	if err != nil {
		t.Fatal(err)
	}
	audio["audio-a"] = []byte("original webm")
	fixture.SetMemoryEnabled(context.Background(), "account-a", true)
	fact, _ := fixture.UpsertMemoryFact(context.Background(), "account-a", "enjoy hiking", "I enjoy hiking", "I enjoy hiking.")
	mux := http.NewServeMux()
	authA, cookieA, csrfA := workspaceTestAuth(t, "account-a")
	registerWorkspaceRoutes(mux, authA, fixture, audio, nil)
	request := httptest.NewRequest(http.MethodGet, "/v1/conversations", nil)
	request.AddCookie(cookieA)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, request)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), saved.ID) {
		t.Fatalf("owner list status=%d body=%s", rec.Code, rec.Body.String())
	}
	request = httptest.NewRequest(http.MethodGet, "/v1/conversations/"+saved.ID+"/messages/"+saved.Messages[0].ID+"/audio", nil)
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, request)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous audio status=%d", rec.Code)
	}
	accounts := authA.Store.(*fakeAccountStore)
	sessionValue, csrfValue, now := "session-account-b", "csrf-account-b", time.Now()
	accounts.sessions[hashOpaqueToken(sessionValue)] = BuddySession{SessionHash: hashOpaqueToken(sessionValue), CSRFHash: hashOpaqueToken(csrfValue), AccountID: "account-b", CreatedAt: now.Add(-time.Minute), ExpiresAt: now.Add(time.Hour)}
	cookieB := &http.Cookie{Name: defaultSessionCookie, Value: sessionValue}
	request = httptest.NewRequest(http.MethodGet, "/v1/conversations/"+saved.ID+"/messages/"+saved.Messages[0].ID+"/audio", nil)
	request.AddCookie(cookieB)
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, request)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("other owner audio status=%d", rec.Code)
	}
	request = httptest.NewRequest(http.MethodGet, "/v1/memory", nil)
	request.AddCookie(cookieB)
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, request)
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), fact.Value) {
		t.Fatalf("other owner memory status=%d body=%s", rec.Code, rec.Body.String())
	}
	request = httptest.NewRequest(http.MethodDelete, "/v1/conversations/"+saved.ID, nil)
	request.AddCookie(cookieA)
	request.AddCookie(csrfA)
	request.Header.Set("Origin", "https://buddy.example")
	request.Header.Set("X-Buddy-CSRF", csrfA.Value)
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, request)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("owner delete status=%d body=%s", rec.Code, rec.Body.String())
	}
	request = httptest.NewRequest(http.MethodGet, "/v1/conversations/"+saved.ID+"/messages/"+saved.Messages[0].ID+"/audio", nil)
	request.AddCookie(cookieA)
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, request)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("deleted audio status=%d", rec.Code)
	}
}

func TestExplicitMemoryExtractionRequiresDirectPreferenceQuote(t *testing.T) {
	facts := extractExplicitMemoryFacts("I enjoy hiking. I think I live near the mountains because I like the view.")
	if len(facts) != 2 {
		t.Fatalf("expected two explicit preferences, got %#v", facts)
	}
	if facts[0].Value != "enjoy hiking" || facts[0].Quote != "I enjoy hiking" {
		t.Fatalf("unexpected supported fact: %#v", facts[0])
	}
	for _, fact := range facts {
		if strings.Contains(strings.ToLower(fact.Value), "live near") {
			t.Fatalf("inferred location was retained: %#v", fact)
		}
	}
	if knownReviewCategory("untrusted") || !knownReviewCategory("tense_consistency") {
		t.Fatal("review category validation changed")
	}
}
