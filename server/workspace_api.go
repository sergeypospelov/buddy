package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

type savedConversationInput struct {
	Title string `json:"title"`
	Turns []struct {
		Role        string `json:"role"`
		Text        string `json:"text"`
		AudioBase64 string `json:"audio_base64,omitempty"`
	} `json:"turns"`
}

func registerWorkspaceRoutes(mux *http.ServeMux, auth *AuthService, store WorkspaceStore, audio PrivateAudioStore, ai TurnAI) {
	protect := func(handler http.Handler, csrf bool) http.Handler {
		if csrf {
			handler = auth.requireCSRF(handler)
		}
		return authenticatedPrincipalHandler(auth, handler)
	}
	mux.Handle("GET /v1/conversations", protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p, _ := verifiedPrincipalFromRequest(r)
		items, err := store.ListSavedConversations(r.Context(), p.AccountID)
		if err != nil {
			privateError(w, http.StatusInternalServerError)
			return
		}
		privateJSON(w, items)
	}), false))
	mux.Handle("POST /v1/conversations", protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input savedConversationInput
		r.Body = http.MaxBytesReader(w, r.Body, 20<<20)
		d := json.NewDecoder(r.Body)
		d.DisallowUnknownFields()
		if d.Decode(&input) != nil || d.Decode(new(any)) != io.EOF || len(input.Turns) == 0 || len(input.Turns) > maxHistoryMsgs || len(input.Turns)%2 != 0 || len(input.Title) > 160 {
			privateError(w, http.StatusBadRequest)
			return
		}
		p, _ := verifiedPrincipalFromRequest(r)
		messages := make([]NewSavedMessage, 0, len(input.Turns))
		written := []string{}
		for i, t := range input.Turns {
			if t.Role != []string{"user", "buddy"}[i%2] || strings.TrimSpace(t.Text) == "" || len(t.Text) > maxHistoryText {
				cleanupPrivateObjects(r.Context(), audio, written)
				privateError(w, http.StatusBadRequest)
				return
			}
			m := NewSavedMessage{Role: t.Role, Text: t.Text}
			if t.Role == "user" {
				raw, err := base64.StdEncoding.DecodeString(t.AudioBase64)
				if err != nil || len(raw) == 0 || len(raw) > maxTurnAudio {
					cleanupPrivateObjects(r.Context(), audio, written)
					privateError(w, http.StatusBadRequest)
					return
				}
				key, err := newStoredID()
			if err != nil {
					cleanupPrivateObjects(r.Context(), audio, written)
					privateError(w, http.StatusBadGateway)
					return
				}
			written = append(written, key)
			if audio.Put(r.Context(), key, raw, "audio/webm") != nil {
				cleanupPrivateObjects(r.Context(), audio, written)
				privateError(w, http.StatusBadGateway)
				return
			}
				m.AudioKey = key
				m.AudioType = "audio/webm"
			} else if t.AudioBase64 != "" {
				cleanupPrivateObjects(r.Context(), audio, written)
				privateError(w, http.StatusBadRequest)
				return
			}
			messages = append(messages, m)
		}
		conversation, err := store.CreateSavedConversation(r.Context(), p.AccountID, strings.TrimSpace(input.Title), messages)
		if err != nil {
			cleanupPrivateObjects(r.Context(), audio, written)
			privateError(w, http.StatusBadGateway)
			return
		}
		w.WriteHeader(http.StatusCreated)
		privateJSON(w, conversation)
	}), true))
	mux.Handle("GET /v1/conversations/{conversationID}", protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p, _ := verifiedPrincipalFromRequest(r)
		c, err := store.GetSavedConversation(r.Context(), p.AccountID, r.PathValue("conversationID"))
		if errors.Is(err, errPrivateResourceNotFound) {
			privateError(w, http.StatusNotFound)
			return
		}
		if err != nil {
			privateError(w, http.StatusInternalServerError)
			return
		}
		privateJSON(w, c)
	}), false))
	mux.Handle("DELETE /v1/conversations/{conversationID}", protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p, _ := verifiedPrincipalFromRequest(r)
		keys, err := store.DeleteSavedConversation(r.Context(), p.AccountID, r.PathValue("conversationID"))
		if errors.Is(err, errPrivateResourceNotFound) {
			privateError(w, http.StatusNotFound)
			return
		}
		if err != nil {
			privateError(w, http.StatusInternalServerError)
			return
		}
		for _, key := range keys {
			if audio.Delete(r.Context(), key) == nil {
				if cleaner, ok := store.(interface {
					CompleteAudioCleanup(context.Context, string) error
				}); ok {
					_ = cleaner.CompleteAudioCleanup(r.Context(), key)
				}
			}
		}
		w.WriteHeader(http.StatusNoContent)
	}), true))
	mux.Handle("GET /v1/conversations/{conversationID}/messages/{messageID}/audio", protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p, _ := verifiedPrincipalFromRequest(r)
		key, contentType, err := store.SavedAudio(r.Context(), p.AccountID, r.PathValue("conversationID"), r.PathValue("messageID"))
		if errors.Is(err, errPrivateResourceNotFound) {
			privateError(w, http.StatusNotFound)
			return
		}
		if err != nil {
			privateError(w, http.StatusInternalServerError)
			return
		}
		stream, err := audio.Open(r.Context(), key)
		if err != nil {
			privateError(w, http.StatusNotFound)
			return
		}
		defer stream.Close()
		w.Header().Set("Content-Type", contentType)
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Disposition", "inline; filename=recording.webm")
		if _, err := io.Copy(w, stream); err != nil {
			return
		}
	}), false))
	mux.Handle("POST /v1/conversations/{conversationID}/turns", protect(newSavedTurnHandler(ai, store, audio), true))
	mux.Handle("POST /v1/conversations/{conversationID}/review", protect(newSavedReviewHandler(asReviewGenerator(ai), store), true))
	mux.Handle("GET /v1/memory", protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p, _ := verifiedPrincipalFromRequest(r)
		state, err := store.Memory(r.Context(), p.AccountID)
		if err != nil {
			privateError(w, http.StatusInternalServerError)
			return
		}
		privateJSON(w, state)
	}), false))
	mux.Handle("PUT /v1/memory", protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Enabled bool `json:"enabled"`
		}
		if decodePrivateJSON(w, r, 8<<10, &input) != nil {
			privateError(w, http.StatusBadRequest)
			return
		}
		p, _ := verifiedPrincipalFromRequest(r)
		if err := store.SetMemoryEnabled(r.Context(), p.AccountID, input.Enabled); err != nil {
			privateError(w, http.StatusInternalServerError)
			return
		}
		state, err := store.Memory(r.Context(), p.AccountID)
		if err != nil {
			privateError(w, http.StatusInternalServerError)
			return
		}
		privateJSON(w, state)
	}), true))
	mux.Handle("PATCH /v1/memory/facts/{factID}", protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Value string `json:"value"`
		}
		if decodePrivateJSON(w, r, 8<<10, &input) != nil || strings.TrimSpace(input.Value) == "" || len(input.Value) > 500 {
			privateError(w, http.StatusBadRequest)
			return
		}
		p, _ := verifiedPrincipalFromRequest(r)
		fact, err := store.UpdateMemoryFact(r.Context(), p.AccountID, r.PathValue("factID"), strings.TrimSpace(input.Value))
		if errors.Is(err, errPrivateResourceNotFound) {
			privateError(w, http.StatusNotFound)
			return
		}
		if err != nil {
			privateError(w, http.StatusInternalServerError)
			return
		}
		privateJSON(w, fact)
	}), true))
	mux.Handle("DELETE /v1/memory/facts/{factID}", protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p, _ := verifiedPrincipalFromRequest(r)
		err := store.DeleteMemoryFact(r.Context(), p.AccountID, r.PathValue("factID"))
		if errors.Is(err, errPrivateResourceNotFound) {
			privateError(w, http.StatusNotFound)
			return
		}
		if err != nil {
			privateError(w, http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}), true))
	mux.Handle("GET /v1/statistics/errors", protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p, _ := verifiedPrincipalFromRequest(r)
		result, err := store.ErrorStatistics(r.Context(), p.AccountID)
		if err != nil {
			privateError(w, http.StatusInternalServerError)
			return
		}
		privateJSON(w, result)
	}), false))
	mux.Handle("GET /v1/statistics/errors/{category}/sources", protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		category := r.PathValue("category")
		if !knownReviewCategory(category) {
			privateError(w, http.StatusBadRequest)
			return
		}
		p, _ := verifiedPrincipalFromRequest(r)
		result, err := store.ErrorSources(r.Context(), p.AccountID, category)
		if err != nil {
			privateError(w, http.StatusInternalServerError)
			return
		}
		privateJSON(w, result)
	}), false))
}

func newSavedTurnHandler(ai TurnAI, store WorkspaceStore, audio PrivateAudioStore) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, history, level, partner, err := parseTurn(r)
		if err != nil {
			writeTurnError(w, err)
			return
		}
		if ai == nil {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		p, ok := verifiedPrincipalFromRequest(r)
		if !ok {
			privateError(w, http.StatusUnauthorized)
			return
		}
		conversation, err := store.GetSavedConversation(r.Context(), p.AccountID, r.PathValue("conversationID"))
		if err != nil {
			privateError(w, http.StatusNotFound)
			return
		}
		history = make([]DialogueMessage, 0, len(conversation.Messages))
		for _, m := range conversation.Messages {
			history = append(history, DialogueMessage{Role: m.Role, Text: m.Text})
		}
		transcript, err := ai.Transcribe(r.Context(), data)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		transcript = strings.TrimSpace(transcript)
		if transcript == "" || len(transcript) > maxTranscript {
			writeTurnError(w, turnError{"invalid_transcript", http.StatusUnprocessableEntity})
			return
		}
		if state, memoryErr := store.Memory(r.Context(), p.AccountID); memoryErr == nil && state.Enabled {
			for _, candidate := range extractExplicitMemoryFacts(transcript) {
				_, _ = store.UpsertMemoryFact(r.Context(), p.AccountID, candidate.Value, candidate.Quote, transcript)
			}
		}
		facts := memoryForPrincipal(r.Context(), store, p.AccountID)
		if memoryAI, ok := ai.(MemoryAwareTurnAI); ok {
			reply, err := memoryAI.ReplyWithMemory(r.Context(), history, transcript, level, partner, facts)
			if err != nil {
				writeTurnError(w, mapAIError(err))
				return
			}
			persistAndReplySavedTurn(w, r, store, audio, p.AccountID, r.PathValue("conversationID"), data, transcript, reply)
			return
		}
		reply, err := ai.Reply(r.Context(), history, transcript, level, partner)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		persistAndReplySavedTurn(w, r, store, audio, p.AccountID, r.PathValue("conversationID"), data, transcript, reply)
	})
}

func persistAndReplySavedTurn(w http.ResponseWriter, r *http.Request, store WorkspaceStore, audio PrivateAudioStore, owner, conversationID string, data []byte, transcript, reply string) {
	key, err := newStoredID()
	if err != nil {
		writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
		return
	}
	if audio.Put(r.Context(), key, data, "audio/webm") != nil {
		_ = audio.Delete(r.Context(), key)
		writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
		return
	}
	messages, err := store.AppendSavedTurn(r.Context(), owner, conversationID, transcript, reply, key, "audio/webm", "")
	if err != nil {
		_ = audio.Delete(r.Context(), key)
		privateError(w, http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(struct {
		Transcript string         `json:"transcript"`
		Reply      string         `json:"reply"`
		Messages   []SavedMessage `json:"messages"`
	}{transcript, reply, messages})
}

func newSavedReviewHandler(generator ReviewGenerator, store WorkspaceStore) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p, ok := verifiedPrincipalFromRequest(r)
		if !ok {
			privateError(w, http.StatusUnauthorized)
			return
		}
		id := r.PathValue("conversationID")
		c, err := store.GetSavedConversation(r.Context(), p.AccountID, id)
		if err != nil {
			privateError(w, http.StatusNotFound)
			return
		}
		turns := make([]ReviewTurn, 0, len(c.Messages))
		for _, m := range c.Messages {
			turns = append(turns, ReviewTurn{ID: m.ID, Role: m.Role, Text: m.Text})
		}
		if generator == nil {
			privateError(w, http.StatusBadGateway)
			return
		}
		review, err := generator.Review(r.Context(), turns)
		if err != nil {
			privateError(w, http.StatusBadGateway)
			return
		}
		review, err = validateReview(review, turns)
		if err != nil {
			privateError(w, http.StatusBadGateway)
			return
		}
		if err := store.SaveConversationReview(r.Context(), p.AccountID, id, review); err != nil {
			privateError(w, http.StatusInternalServerError)
			return
		}
		privateJSON(w, review)
	})
}

func decodePrivateJSON(w http.ResponseWriter, r *http.Request, limit int64, target any) error {
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	if d.Decode(target) != nil {
		return errors.New("invalid json")
	}
	if d.Decode(new(any)) != io.EOF {
		return errors.New("extra json")
	}
	return nil
}
func privateJSON(w http.ResponseWriter, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_ = json.NewEncoder(w).Encode(value)
}
func privateError(w http.ResponseWriter, status int) {
	w.Header().Set("Cache-Control", "no-store")
	http.Error(w, http.StatusText(status), status)
}
func cleanupPrivateObjects(ctx context.Context, audio PrivateAudioStore, keys []string) {
	for _, key := range keys {
		_ = audio.Delete(ctx, key)
	}
}
