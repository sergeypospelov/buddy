//go:build e2e

package main

import (
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"time"
)

type e2eWorkspaceStore struct {
	mu            sync.Mutex
	conversations map[string]map[string]SavedConversation
	memory        map[string]MemoryState
	reviews       map[string]map[string]ConversationReview
}

func newE2EWorkspaceStore() *e2eWorkspaceStore {
	return &e2eWorkspaceStore{conversations: map[string]map[string]SavedConversation{}, memory: map[string]MemoryState{}, reviews: map[string]map[string]ConversationReview{}}
}
func (s *e2eWorkspaceStore) CreateSavedConversation(_ context.Context, owner, title string, input []NewSavedMessage) (SavedConversation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id, _ := newAccountID()
	now := time.Now()
	c := SavedConversation{ID: id, Title: title, CreatedAt: now, UpdatedAt: now, Messages: []SavedMessage{}}
	for i, m := range input {
		mid, _ := newAccountID()
		c.Messages = append(c.Messages, SavedMessage{ID: mid, Role: m.Role, Text: m.Text, Sequence: int64(i + 1), AudioKey: m.AudioKey, AudioType: m.AudioType, HasAudio: m.AudioKey != ""})
	}
	if s.conversations[owner] == nil {
		s.conversations[owner] = map[string]SavedConversation{}
	}
	s.conversations[owner][id] = c
	return c, nil
}
func (s *e2eWorkspaceStore) ListSavedConversations(_ context.Context, owner string) ([]SavedConversation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []SavedConversation{}
	for _, c := range s.conversations[owner] {
		copy := c
		copy.Messages = nil
		out = append(out, copy)
	}
	return out, nil
}
func (s *e2eWorkspaceStore) GetSavedConversation(_ context.Context, owner, id string) (SavedConversation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.conversations[owner][id]
	if !ok {
		return c, errPrivateResourceNotFound
	}
	return c, nil
}
func (s *e2eWorkspaceStore) AppendSavedTurn(_ context.Context, owner, id, transcript, reply, key, contentType, _ string) ([]SavedMessage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.conversations[owner][id]
	if !ok {
		return nil, errPrivateResourceNotFound
	}
	sequence := int64(len(c.Messages))
	userID, _ := newAccountID()
	buddyID, _ := newAccountID()
	appendix := []SavedMessage{{ID: userID, Role: "user", Text: transcript, Sequence: sequence + 1, AudioKey: key, AudioType: contentType, HasAudio: true}, {ID: buddyID, Role: "buddy", Text: reply, Sequence: sequence + 2}}
	c.Messages = append(c.Messages, appendix...)
	c.UpdatedAt = time.Now()
	s.conversations[owner][id] = c
	return appendix, nil
}
func (s *e2eWorkspaceStore) SavedAudio(_ context.Context, owner, id, messageID string) (string, string, error) {
	c, ok := s.conversations[owner][id]
	if !ok {
		return "", "", errPrivateResourceNotFound
	}
	for _, m := range c.Messages {
		if m.ID == messageID && m.Role == "user" && m.AudioKey != "" {
			return m.AudioKey, m.AudioType, nil
		}
	}
	return "", "", errPrivateResourceNotFound
}
func (s *e2eWorkspaceStore) DeleteSavedConversation(_ context.Context, owner, id string) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.conversations[owner][id]
	if !ok {
		return nil, errPrivateResourceNotFound
	}
	delete(s.conversations[owner], id)
	keys := []string{}
	for _, m := range c.Messages {
		if m.AudioKey != "" {
			keys = append(keys, m.AudioKey)
		}
	}
	return keys, nil
}
func (s *e2eWorkspaceStore) SetMemoryEnabled(_ context.Context, owner string, enabled bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.memory[owner]
	state.Enabled = enabled
	if state.Facts == nil {
		state.Facts = []MemoryFact{}
	}
	s.memory[owner] = state
	return nil
}
func (s *e2eWorkspaceStore) Memory(_ context.Context, owner string) (MemoryState, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.memory[owner]
	if state.Facts == nil {
		state.Facts = []MemoryFact{}
	}
	return state, nil
}
func (s *e2eWorkspaceStore) UpsertMemoryFact(_ context.Context, owner, value, quote, _ string) (MemoryFact, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.memory[owner]
	for i, f := range state.Facts {
		if strings.EqualFold(f.Value, value) {
			state.Facts[i].SourceQuote = quote
			s.memory[owner] = state
			return state.Facts[i], nil
		}
	}
	id, _ := newAccountID()
	fact := MemoryFact{ID: id, Value: value, SourceQuote: quote, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	state.Facts = append(state.Facts, fact)
	s.memory[owner] = state
	return fact, nil
}
func (s *e2eWorkspaceStore) UpdateMemoryFact(_ context.Context, owner, id, value string) (MemoryFact, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.memory[owner]
	for i, f := range state.Facts {
		if f.ID == id {
			state.Facts[i].Value = value
			state.Facts[i].UpdatedAt = time.Now()
			s.memory[owner] = state
			return state.Facts[i], nil
		}
	}
	return MemoryFact{}, errPrivateResourceNotFound
}
func (s *e2eWorkspaceStore) DeleteMemoryFact(_ context.Context, owner, id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.memory[owner]
	for i, f := range state.Facts {
		if f.ID == id {
			state.Facts = append(state.Facts[:i], state.Facts[i+1:]...)
			s.memory[owner] = state
			return nil
		}
	}
	return errPrivateResourceNotFound
}
func (s *e2eWorkspaceStore) SaveConversationReview(_ context.Context, owner, id string, review ConversationReview) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.reviews[owner] == nil {
		s.reviews[owner] = map[string]ConversationReview{}
	}
	s.reviews[owner][id] = review
	return nil
}
func (s *e2eWorkspaceStore) ErrorStatistics(_ context.Context, owner string) ([]ErrorCategoryStatistics, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	snapshots := []SavedReviewSnapshot{}
	for id, conversation := range s.conversations[owner] {
		review, ok := s.reviews[owner][id]
		if !ok {
			continue
		}
		turns := []ReviewTurn{}
		for _, m := range conversation.Messages {
			turns = append(turns, ReviewTurn{ID: m.ID, Role: m.Role, Text: m.Text})
		}
		snapshot := review
		snapshots = append(snapshots, SavedReviewSnapshot{OwnerAccountID: owner, ConversationID: id, Saved: true, Turns: turns, Review: &snapshot})
	}
	return aggregateSavedReviewStatistics(owner, snapshots), nil
}
func (s *e2eWorkspaceStore) ErrorSources(_ context.Context, owner, category string) ([]ErrorSource, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []ErrorSource{}
	for id, review := range s.reviews[owner] {
		if _, ok := s.conversations[owner][id]; !ok {
			continue
		}
		for _, finding := range review.Corrections {
			if finding.Category == category {
				out = append(out, ErrorSource{Category: category, FindingID: finding.ID, ConversationID: id, SourceMessageID: finding.SourceMessageID, Quote: finding.Quote})
			}
		}
	}
	return out, nil
}

type e2ePrivateAudioStore struct {
	mu    sync.Mutex
	items map[string][]byte
}

func (s *e2ePrivateAudioStore) Put(_ context.Context, key string, value []byte, contentType string) error {
	if contentType != "audio/webm" || len(value) == 0 {
		return errors.New("unsupported test audio")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.items[key] = append([]byte(nil), value...)
	return nil
}
func (s *e2ePrivateAudioStore) Open(_ context.Context, key string) (io.ReadCloser, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	value, ok := s.items[key]
	if !ok {
		return nil, errPrivateResourceNotFound
	}
	return io.NopCloser(strings.NewReader(string(value))), nil
}
func (s *e2ePrivateAudioStore) Delete(_ context.Context, key string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.items, key)
	return nil
}
