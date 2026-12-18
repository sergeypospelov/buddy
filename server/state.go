package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
)

type Account struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Provider string `json:"provider"`
}

type StoredTurn struct {
	Transcript string `json:"transcript"`
	Reply      string `json:"reply"`
	Audio      string `json:"audio,omitempty"`
}

type Conversation struct {
	ID        string       `json:"id"`
	AccountID string       `json:"accountId"`
	CreatedAt time.Time    `json:"createdAt"`
	Turns     []StoredTurn `json:"turns"`
}

type MemoryFact struct {
	ID      string `json:"id"`
	Account string `json:"accountId"`
	Text    string `json:"text"`
}

type Review struct {
	ConversationID string            `json:"conversationId"`
	AccountID      string            `json:"accountId"`
	Success        string            `json:"success"`
	Error          *ReviewedError    `json:"error,omitempty"`
	Criteria       map[string]string `json:"criteria"`
	WordCount      int               `json:"wordCount"`
}

type ReviewedError struct {
	Quote       string `json:"quote"`
	Correction  string `json:"correction"`
	Explanation string `json:"explanation"`
	Category    string `json:"category"`
}

type AppState struct {
	mu            sync.RWMutex
	file          string
	Accounts      map[string]Account      `json:"accounts"`
	Conversations map[string]Conversation `json:"conversations"`
	Memory        map[string][]MemoryFact `json:"memory"`
	Reviews       map[string][]Review     `json:"reviews"`
}

func newAppState() *AppState {
	path := os.Getenv("BUDDY_STATE_FILE")
	if path == "" {
		path = "buddy-state.json"
	}
	state := &AppState{
		file:          path,
		Accounts:      map[string]Account{},
		Conversations: map[string]Conversation{},
		Memory:        map[string][]MemoryFact{},
		Reviews:       map[string][]Review{},
	}
	state.load()
	return state
}

func (s *AppState) load() {
	data, err := os.ReadFile(s.file)
	if err != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_ = json.Unmarshal(data, s)
	if s.Accounts == nil {
		s.Accounts = map[string]Account{}
	}
	if s.Conversations == nil {
		s.Conversations = map[string]Conversation{}
	}
	if s.Memory == nil {
		s.Memory = map[string][]MemoryFact{}
	}
	if s.Reviews == nil {
		s.Reviews = map[string][]Review{}
	}
}

func (s *AppState) persistLocked() error {
	data, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(s.file, data, 0600)
}

func randomID(prefix string) string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return prefix + "-" + hex.EncodeToString(b)
}

func (s *AppState) login(provider, name string) Account {
	s.mu.Lock()
	defer s.mu.Unlock()
	provider = strings.TrimSpace(provider)
	name = strings.TrimSpace(name)
	if provider == "" {
		provider = "demo"
	}
	if name == "" {
		name = "Buddy Learner"
	}
	for _, account := range s.Accounts {
		if account.Provider == provider && account.Name == name {
			return account
		}
	}
	accountID := randomID("account")
	account := Account{ID: accountID, Name: name, Provider: provider}
	s.Accounts[accountID] = account
	_ = s.persistLocked()
	return account
}

func (s *AppState) account(accountID string) (Account, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	account, ok := s.Accounts[accountID]
	return account, ok
}

func (s *AppState) addTurn(accountID, conversationID, transcript, reply, audio string) string {
	if accountID == "" {
		return conversationID
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if conversationID == "" {
		conversationID = randomID("conversation")
	}
	conversation := s.Conversations[conversationID]
	conversation.ID = conversationID
	conversation.AccountID = accountID
	if conversation.CreatedAt.IsZero() {
		conversation.CreatedAt = time.Now().UTC()
	}
	conversation.Turns = append(conversation.Turns, StoredTurn{Transcript: transcript, Reply: reply, Audio: audio})
	s.Conversations[conversationID] = conversation
	_ = s.persistLocked()
	return conversationID
}

func (s *AppState) conversations(accountID string) []Conversation {
	s.mu.RLock()
	defer s.mu.RUnlock()
	result := []Conversation{}
	for _, conversation := range s.Conversations {
		if conversation.AccountID == accountID {
			result = append(result, conversation)
		}
	}
	sort.Slice(result, func(i, j int) bool { return result[i].CreatedAt.Before(result[j].CreatedAt) })
	return result
}

func (s *AppState) deleteConversation(accountID, conversationID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	conversation, ok := s.Conversations[conversationID]
	if !ok || conversation.AccountID != accountID {
		return false
	}
	delete(s.Conversations, conversationID)
	delete(s.Reviews, conversationID)
	_ = s.persistLocked()
	return true
}

func (s *AppState) memory(accountID string) []MemoryFact {
	s.mu.RLock()
	defer s.mu.RUnlock()
	result := append([]MemoryFact(nil), s.Memory[accountID]...)
	sort.Slice(result, func(i, j int) bool { return result[i].ID < result[j].ID })
	return result
}

func (s *AppState) setMemory(accountID, factText string) MemoryFact {
	s.mu.Lock()
	defer s.mu.Unlock()
	fact := MemoryFact{ID: randomID("fact"), Account: accountID, Text: strings.TrimSpace(factText)}
	s.Memory[accountID] = append(s.Memory[accountID], fact)
	_ = s.persistLocked()
	return fact
}

func (s *AppState) updateMemory(accountID, factID, text string) (MemoryFact, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, fact := range s.Memory[accountID] {
		if fact.ID == factID {
			fact.Text = strings.TrimSpace(text)
			s.Memory[accountID][i] = fact
			_ = s.persistLocked()
			return fact, true
		}
	}
	return MemoryFact{}, false
}

func (s *AppState) deleteMemory(accountID, factID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, fact := range s.Memory[accountID] {
		if fact.ID == factID {
			s.Memory[accountID] = append(s.Memory[accountID][:i], s.Memory[accountID][i+1:]...)
			_ = s.persistLocked()
			return true
		}
	}
	return false
}

func (s *AppState) addReview(review Review) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.Reviews[review.ConversationID] = append(s.Reviews[review.ConversationID], review)
	_ = s.persistLocked()
}

func (s *AppState) stats(accountID string) map[string]any {
	s.mu.RLock()
	defer s.mu.RUnlock()
	categories := map[string]int{}
	totalWords := 0
	for conversationID, reviews := range s.Reviews {
		conversation, exists := s.Conversations[conversationID]
		if !exists || conversation.AccountID != accountID {
			continue
		}
		for _, review := range reviews {
			totalWords += review.WordCount
			if review.Error != nil {
				categories[review.Error.Category]++
			}
		}
	}
	per100 := map[string]float64{}
	for category, count := range categories {
		value := 0.0
		if totalWords > 0 {
			value = float64(count) * 100 / float64(totalWords)
		}
		per100[category] = value
	}
	return map[string]any{"words": totalWords, "categories": categories, "per100Words": per100}
}

func authorizedAccount(r *http.Request, s *AppState) (Account, bool) {
	token := r.Header.Get("Authorization")
	token = strings.TrimSpace(strings.TrimPrefix(token, "Bearer "))
	if token == "" {
		token = r.Header.Get("X-Buddy-Account")
	}
	return s.account(token)
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func decodeJSON(r *http.Request, target any) error {
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	return decoder.Decode(target)
}

func stateHandlers(state *AppState) map[string]http.Handler {
	return map[string]http.Handler{}
}

func registerStateRoutes(mux *http.ServeMux, state *AppState) {
	mux.Handle("/v1/auth/login", methodHandler(http.MethodPost, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Provider string `json:"provider"`
			Name     string `json:"name"`
		}
		if decodeJSON(r, &input) != nil {
			writeJSON(w, 400, map[string]string{"code": "invalid_request"})
			return
		}
		account := state.login(input.Provider, input.Name)
		writeJSON(w, 200, map[string]any{"account": account, "token": account.ID})
	})))

	mux.Handle("/v1/profile", methodHandler(http.MethodGet, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		account, ok := authorizedAccount(r, state)
		if !ok {
			writeJSON(w, 401, map[string]string{"code": "unauthorized"})
			return
		}
		writeJSON(w, 200, account)
	})))

	mux.Handle("/v1/conversations", methodHandler(http.MethodGet, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		account, ok := authorizedAccount(r, state)
		if !ok {
			writeJSON(w, 401, map[string]string{"code": "unauthorized"})
			return
		}
		writeJSON(w, 200, map[string]any{"conversations": state.conversations(account.ID)})
	})))

	mux.Handle("/v1/conversations/delete", methodHandler(http.MethodPost, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		account, ok := authorizedAccount(r, state)
		if !ok {
			writeJSON(w, 401, map[string]string{"code": "unauthorized"})
			return
		}
		var input struct {
			ID string `json:"id"`
		}
		if decodeJSON(r, &input) != nil {
			writeJSON(w, 400, map[string]string{"code": "invalid_request"})
			return
		}
		if !state.deleteConversation(account.ID, input.ID) {
			writeJSON(w, 404, map[string]string{"code": "not_found"})
			return
		}
		writeJSON(w, 200, map[string]bool{"deleted": true})
	})))

	mux.Handle("/v1/memory", methodHandler(http.MethodGet, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		account, ok := authorizedAccount(r, state)
		if !ok {
			writeJSON(w, 401, map[string]string{"code": "unauthorized"})
			return
		}
		writeJSON(w, 200, map[string]any{"facts": state.memory(account.ID)})
	})))

	mux.Handle("/v1/memory/save", methodHandler(http.MethodPost, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		account, ok := authorizedAccount(r, state)
		if !ok {
			writeJSON(w, 401, map[string]string{"code": "unauthorized"})
			return
		}
		var input struct {
			Text string `json:"text"`
		}
		if decodeJSON(r, &input) != nil || strings.TrimSpace(input.Text) == "" {
			writeJSON(w, 400, map[string]string{"code": "invalid_request"})
			return
		}
		writeJSON(w, 200, state.setMemory(account.ID, input.Text))
	})))

	mux.Handle("/v1/memory/update", methodHandler(http.MethodPost, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		account, ok := authorizedAccount(r, state)
		if !ok {
			writeJSON(w, 401, map[string]string{"code": "unauthorized"})
			return
		}
		var input struct {
			ID   string `json:"id"`
			Text string `json:"text"`
		}
		if decodeJSON(r, &input) != nil {
			writeJSON(w, 400, map[string]string{"code": "invalid_request"})
			return
		}
		fact, ok := state.updateMemory(account.ID, input.ID, input.Text)
		if !ok {
			writeJSON(w, 404, map[string]string{"code": "not_found"})
			return
		}
		writeJSON(w, 200, fact)
	})))

	mux.Handle("/v1/memory/delete", methodHandler(http.MethodPost, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		account, ok := authorizedAccount(r, state)
		if !ok {
			writeJSON(w, 401, map[string]string{"code": "unauthorized"})
			return
		}
		var input struct {
			ID string `json:"id"`
		}
		if decodeJSON(r, &input) != nil {
			writeJSON(w, 400, map[string]string{"code": "invalid_request"})
			return
		}
		if !state.deleteMemory(account.ID, input.ID) {
			writeJSON(w, 404, map[string]string{"code": "not_found"})
			return
		}
		writeJSON(w, 200, map[string]bool{"deleted": true})
	})))

	mux.Handle("/v1/review", methodHandler(http.MethodPost, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		account, ok := authorizedAccount(r, state)
		if !ok {
			writeJSON(w, 401, map[string]string{"code": "unauthorized"})
			return
		}
		var input struct {
			ConversationID string   `json:"conversationId"`
			Texts          []string `json:"texts"`
		}
		if decodeJSON(r, &input) != nil {
			writeJSON(w, 400, map[string]string{"code": "invalid_request"})
			return
		}
		joined := strings.Join(input.Texts, " ")
		words := strings.Fields(joined)
		successText := "Недостаточно реплик для примера."
		if len(input.Texts) > 0 && strings.TrimSpace(input.Texts[0]) != "" {
			successText = strings.TrimSpace(input.Texts[0])
		}
		review := Review{
			ConversationID: input.ConversationID,
			AccountID:      account.ID,
			Success:        successText,
			Criteria: map[string]string{
				"Грамматика":      "Недостаточно данных",
				"Времена":         "Недостаточно данных",
				"Словарный запас": "Недостаточно данных",
				"Связность":       "Недостаточно данных",
			},
			WordCount: len(words),
		}
		lower := strings.ToLower(joined)
		if len(words) >= 5 {
			review.Criteria["Грамматика"] = "Пример содержит достаточное число слов для проверки: " + successText
		}
		if len(words) >= 8 {
			review.Criteria["Словарный запас"] = "Достаточно слов для оценки разнообразия: " + successText
			review.Criteria["Связность"] = "Реплика достаточно развёрнута для оценки связности."
		}
		if strings.Contains(lower, " i go ") || strings.HasPrefix(lower, "i go ") || strings.Contains(lower, " i go to ") {
			review.Error = &ReviewedError{Quote: "I go", Correction: "I went", Explanation: "Для завершенного действия в прошлом используйте Past Simple.", Category: "past_tense"}
			review.Criteria["Времена"] = "Найдено изменение прошедшего времени"
		} else if len(words) >= 5 {
			review.Criteria["Времена"] = "Явного несогласования времён в примере не найдено."
		}
		state.addReview(review)
		writeJSON(w, 200, review)
	})))

	mux.Handle("/v1/stats", methodHandler(http.MethodGet, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		account, ok := authorizedAccount(r, state)
		if !ok {
			writeJSON(w, 401, map[string]string{"code": "unauthorized"})
			return
		}
		writeJSON(w, 200, state.stats(account.ID))
	})))

	mux.Handle("/v1/exercise", methodHandler(http.MethodPost, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, ok := authorizedAccount(r, state)
		if !ok {
			writeJSON(w, 401, map[string]string{"code": "unauthorized"})
			return
		}
		var input struct {
			Category string `json:"category"`
			Answer   string `json:"answer"`
		}
		if decodeJSON(r, &input) != nil {
			writeJSON(w, 400, map[string]string{"code": "invalid_request"})
			return
		}
		prompt := "Расскажите, что вы делали вчера."
		if input.Category != "past_tense" {
			prompt = "Расскажите о своей привычке или недавнем опыте."
		}
		answer := strings.TrimSpace(input.Answer)
		feedback := "Ответьте одним или двумя предложениями, затем повторите попытку."
		if answer != "" {
			if input.Category == "past_tense" && strings.Contains(strings.ToLower(answer), " yesterday") {
				feedback = "Хорошая попытка: ответ привязан ко вчерашнему дню. Проверьте Past Simple и повторите с новым глаголом."
			} else if len(strings.Fields(answer)) >= 3 {
				feedback = "Ответ достаточно развёрнут. Повторите попытку, сохранив основную трудность и добавив конкретную подробность."
			} else {
				feedback = "Ответ слишком короткий для обратной связи. Добавьте действие и подробность, затем повторите попытку."
			}
		}
		writeJSON(w, 200, map[string]string{"prompt": prompt, "category": input.Category, "feedback": feedback})
	})))

}
