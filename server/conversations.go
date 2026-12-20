package main

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	maxConversationBody  = 64 << 20
	maxConversationJSON  = 1 << 20
	maxConversationMsgs  = 200
	maxMessageText       = 16 << 10
	maxConversationTitle = 200
)

func handleConversations(store *Store) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, ok := requireUser(w, r, store)
		if !ok {
			return
		}
		switch r.Method {
		case http.MethodGet:
			writeJSON(w, http.StatusOK, map[string]any{"conversations": store.ListConversations(user.ID)})
		case http.MethodPost:
			saveConversation(w, r, store, user, "")
		default:
			w.Header().Set("Allow", "GET, POST")
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed")
		}
	})
}

func handleConversationItem(store *Store, ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, ok := requireUser(w, r, store)
		if !ok {
			return
		}
		rest := strings.TrimPrefix(r.URL.Path, "/v1/conversations/")
		parts := strings.Split(strings.Trim(rest, "/"), "/")
		if len(parts) == 0 || parts[0] == "" {
			writeJSONError(w, http.StatusNotFound, "not_found")
			return
		}
		id := parts[0]
		if !validID(id) {
			writeJSONError(w, http.StatusNotFound, "not_found")
			return
		}
		switch {
		case len(parts) == 1 && r.Method == http.MethodGet:
			conversation, found := store.GetConversation(user.ID, id)
			if !found {
				writeJSONError(w, http.StatusNotFound, "not_found")
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"conversation": conversation})
		case len(parts) == 1 && r.Method == http.MethodPut:
			saveConversation(w, r, store, user, id)
		case len(parts) == 1 && r.Method == http.MethodDelete:
			if !store.DeleteConversation(user.ID, id) {
				writeJSONError(w, http.StatusNotFound, "not_found")
				return
			}
			w.WriteHeader(http.StatusNoContent)
		case len(parts) == 2 && parts[1] == "review" && r.Method == http.MethodPost:
			reviewConversation(w, r, store, ai, user, id)
		case len(parts) == 3 && parts[1] == "audio" && r.Method == http.MethodGet:
			serveConversationAudio(w, r, store, user, id, parts[2])
		default:
			writeJSONError(w, http.StatusNotFound, "not_found")
		}
	})
}

func saveConversation(w http.ResponseWriter, r *http.Request, store *Store, user *User, id string) {
	r.Body = http.MaxBytesReader(w, r.Body, maxConversationBody)
	if err := r.ParseMultipartForm(maxConversationBody); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_request")
		return
	}
	if r.MultipartForm != nil {
		defer r.MultipartForm.RemoveAll()
	}
	raw := r.FormValue("conversation")
	if raw == "" || len(raw) > maxConversationJSON {
		writeJSONError(w, http.StatusBadRequest, "invalid_conversation")
		return
	}
	var conversation Conversation
	if err := json.Unmarshal([]byte(raw), &conversation); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_conversation")
		return
	}
	conversation.ID = id
	if err := validateConversation(&conversation); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_conversation")
		return
	}
	audio := map[int][]byte{}
	for index := range conversation.Messages {
		file, header, err := r.FormFile("audio-" + strconv.Itoa(index))
		if errors.Is(err, http.ErrMissingFile) || err != nil {
			continue
		}
		data, readErr := io.ReadAll(io.LimitReader(file, maxTurnAudio+1))
		file.Close()
		if readErr != nil || len(data) == 0 || len(data) > maxTurnAudio {
			writeJSONError(w, http.StatusBadRequest, "invalid_audio")
			return
		}
		if header != nil && header.Size > maxTurnAudio {
			writeJSONError(w, http.StatusRequestEntityTooLarge, "audio_too_large")
			return
		}
		audio[index] = data
	}
	saved, err := store.SaveConversation(user.ID, &conversation, audio)
	if err != nil {
		switch {
		case errors.Is(err, errConversationNotFound):
			writeJSONError(w, http.StatusNotFound, "not_found")
		case errors.Is(err, errConversationInvalidID):
			writeJSONError(w, http.StatusBadRequest, "invalid_conversation")
		default:
			writeJSONError(w, http.StatusInternalServerError, "save_failed")
		}
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"conversation": saved})
}

func validateConversation(conversation *Conversation) error {
	if len(conversation.Messages) == 0 || len(conversation.Messages) > maxConversationMsgs {
		return errors.New("message count")
	}
	conversation.Title = strings.TrimSpace(conversation.Title)
	if conversation.Title == "" {
		conversation.Title = defaultConversationTitle(conversation.Messages)
	}
	if len(conversation.Title) > maxConversationTitle {
		conversation.Title = conversation.Title[:maxConversationTitle]
	}
	for index := range conversation.Messages {
		message := &conversation.Messages[index]
		message.Text = strings.TrimSpace(message.Text)
		if message.Text == "" || len(message.Text) > maxMessageText {
			return errors.New("message text")
		}
		if message.Role != "user" && message.Role != "buddy" {
			return errors.New("message role")
		}
		if message.Role != []string{"user", "buddy"}[index%2] {
			return errors.New("message order")
		}
		if message.Role == "buddy" && message.HasAudio {
			message.HasAudio = false
		}
		message.Words = message.Words[:min(len(message.Words), 500)]
		if message.CreatedAt.IsZero() {
			message.CreatedAt = time.Now().UTC()
		}
	}
	if conversation.Review != nil {
		// The review may have been produced before the conversation was saved.
		// Sanitize it against the saved messages so statistics can trust it.
		review := sanitizeReview(*conversation.Review, messagesForReview(conversation.Messages))
		conversation.Review = &review
	}
	return nil
}

func defaultConversationTitle(messages []StoredMessage) string {
	for _, message := range messages {
		if message.Role == "user" {
			title := strings.TrimSpace(message.Text)
			if len([]rune(title)) > 60 {
				title = string([]rune(title)[:60]) + "…"
			}
			if title != "" {
				return title
			}
		}
	}
	return "Разговор"
}

func serveConversationAudio(w http.ResponseWriter, r *http.Request, store *Store, user *User, id, rawIndex string) {
	index, err := strconv.Atoi(rawIndex)
	if err != nil {
		writeJSONError(w, http.StatusNotFound, "not_found")
		return
	}
	path, found := store.AudioPath(user.ID, id, index)
	if !found {
		writeJSONError(w, http.StatusNotFound, "not_found")
		return
	}
	file, err := os.Open(path)
	if err != nil {
		writeJSONError(w, http.StatusNotFound, "not_found")
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		writeJSONError(w, http.StatusNotFound, "not_found")
		return
	}
	w.Header().Set("Content-Type", "audio/webm")
	w.Header().Set("Cache-Control", "private, no-store")
	http.ServeContent(w, r, "", info.ModTime(), file)
}

func reviewConversation(w http.ResponseWriter, r *http.Request, store *Store, ai TurnAI, user *User, id string) {
	conversation, found := store.GetConversation(user.ID, id)
	if !found {
		writeJSONError(w, http.StatusNotFound, "not_found")
		return
	}
	coach, ok := ai.(CoachAI)
	if !ok {
		writeJSONError(w, http.StatusServiceUnavailable, "review_unavailable")
		return
	}
	memories := []string{}
	if user.Settings.Memory {
		for _, fact := range store.Memories(user.ID) {
			memories = append(memories, fact.Text)
		}
	}
	review, err := coach.Review(r.Context(), messagesForReview(conversation.Messages), memories)
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, "review_failed")
		return
	}
	review = sanitizeReview(review, messagesForReview(conversation.Messages))
	saved, ok := store.SaveReview(user.ID, id, review)
	if !ok {
		writeJSONError(w, http.StatusInternalServerError, "review_failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"review": saved})
}

func messagesForReview(messages []StoredMessage) []ReviewMessage {
	result := make([]ReviewMessage, len(messages))
	for i, message := range messages {
		result[i] = ReviewMessage{
			Role: message.Role, Text: message.Text, Words: message.Words, Uncertain: message.Uncertain,
		}
	}
	return result
}

func handleStatelessReview(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return
		}
		coach, ok := ai.(CoachAI)
		if !ok {
			writeJSONError(w, http.StatusServiceUnavailable, "review_unavailable")
			return
		}
		var body struct {
			Messages []ReviewMessage `json:"messages"`
			Memories []string        `json:"memories"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 512<<10)).Decode(&body); err != nil || len(body.Messages) == 0 || len(body.Messages) > maxConversationMsgs {
			writeJSONError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		for _, message := range body.Messages {
			if message.Text == "" || len(message.Text) > maxMessageText || (message.Role != "user" && message.Role != "buddy") {
				writeJSONError(w, http.StatusBadRequest, "invalid_request")
				return
			}
		}
		review, err := coach.Review(r.Context(), body.Messages, body.Memories)
		if err != nil {
			writeJSONError(w, http.StatusBadGateway, "review_failed")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"review": sanitizeReview(review, body.Messages)})
	})
}

func handlePractice(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return
		}
		coach, ok := ai.(CoachAI)
		if !ok {
			writeJSONError(w, http.StatusServiceUnavailable, "practice_unavailable")
			return
		}
		var body struct {
			Category string `json:"category"`
			Quote    string `json:"quote"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 8<<10)).Decode(&body); err != nil || strings.TrimSpace(body.Quote) == "" {
			writeJSONError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		prompt, err := coach.Practice(r.Context(), body.Category, body.Quote)
		if err != nil {
			writeJSONError(w, http.StatusBadGateway, "practice_failed")
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"prompt": prompt})
	})
}

func handlePracticeFeedback(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return
		}
		coach, ok := ai.(CoachAI)
		if !ok {
			writeJSONError(w, http.StatusServiceUnavailable, "practice_unavailable")
			return
		}
		var body struct {
			Category string `json:"category"`
			Exercise string `json:"exercise"`
			Answer   string `json:"answer"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 8<<10)).Decode(&body); err != nil || strings.TrimSpace(body.Answer) == "" || strings.TrimSpace(body.Exercise) == "" {
			writeJSONError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		feedback, err := coach.PracticeFeedback(r.Context(), body.Exercise, body.Answer, body.Category)
		if err != nil {
			writeJSONError(w, http.StatusBadGateway, "practice_failed")
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"feedback": feedback})
	})
}

func handleStats(store *Store) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return
		}
		user, ok := requireUser(w, r, store)
		if !ok {
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"stats": store.Stats(user.ID)})
	})
}
