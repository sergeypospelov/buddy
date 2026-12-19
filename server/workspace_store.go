package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

var (
	errPrivateResourceNotFound = errors.New("private resource not found")
	errInvalidConversation     = errors.New("invalid conversation")
)

type SavedMessage struct {
	ID        string    `json:"id"`
	Role      string    `json:"role"`
	Text      string    `json:"text"`
	Sequence  int64     `json:"sequence"`
	HasAudio  bool      `json:"has_audio,omitempty"`
	CreatedAt time.Time `json:"created_at,omitempty"`
	AudioKey  string    `json:"-"`
	AudioType string    `json:"-"`
}

type SavedConversation struct {
	ID        string         `json:"id"`
	Title     string         `json:"title"`
	CreatedAt time.Time      `json:"created_at"`
	UpdatedAt time.Time      `json:"updated_at"`
	Messages  []SavedMessage `json:"messages,omitempty"`
}

type NewSavedMessage struct {
	Role      string
	Text      string
	AudioKey  string
	AudioType string
}

type MemoryFact struct {
	ID          string    `json:"id"`
	Value       string    `json:"value"`
	SourceQuote string    `json:"source_quote"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
}

type MemoryState struct {
	Enabled bool         `json:"enabled"`
	Facts   []MemoryFact `json:"facts"`
}

type ErrorSource struct {
	Category        string `json:"category"`
	FindingID       string `json:"finding_id"`
	ConversationID  string `json:"conversation_id"`
	SourceMessageID string `json:"source_message_id"`
	Quote           string `json:"quote"`
}

// WorkspaceStore is implemented by the authenticated PostgreSQL repository.
// Owners always come from verifiedPrincipalFromRequest, never from a payload.
type WorkspaceStore interface {
	CreateSavedConversation(context.Context, string, string, []NewSavedMessage) (SavedConversation, error)
	ListSavedConversations(context.Context, string) ([]SavedConversation, error)
	GetSavedConversation(context.Context, string, string) (SavedConversation, error)
	AppendSavedTurn(context.Context, string, string, string, string, string, string, string) ([]SavedMessage, error)
	SavedAudio(context.Context, string, string, string) (string, string, error)
	DeleteSavedConversation(context.Context, string, string) ([]string, error)
	SetMemoryEnabled(context.Context, string, bool) error
	Memory(context.Context, string) (MemoryState, error)
	UpsertMemoryFact(context.Context, string, string, string, string) (MemoryFact, error)
	UpdateMemoryFact(context.Context, string, string, string) (MemoryFact, error)
	DeleteMemoryFact(context.Context, string, string) error
	SaveConversationReview(context.Context, string, string, ConversationReview) error
	ErrorStatistics(context.Context, string) ([]ErrorCategoryStatistics, error)
	ErrorSources(context.Context, string, string) ([]ErrorSource, error)
}

type PostgresWorkspaceStore struct{ db *sql.DB }

func (s *PostgresAccountStore) Workspace() WorkspaceStore { return &PostgresWorkspaceStore{db: s.db} }

func (s *PostgresWorkspaceStore) ProcessAudioCleanup(ctx context.Context, audio PrivateAudioStore) error {
	rows, err := s.db.QueryContext(ctx, `SELECT object_key, attempts FROM buddy_audio_cleanup_queue WHERE next_attempt_at <= $1 ORDER BY next_attempt_at LIMIT 100`, time.Now().UTC())
	if err != nil {
		return errors.New("read private audio cleanup queue")
	}
	type cleanup struct {
		key      string
		attempts int
	}
	items := []cleanup{}
	for rows.Next() {
		var item cleanup
		if err := rows.Scan(&item.key, &item.attempts); err != nil {
			rows.Close()
			return errors.New("read private audio cleanup item")
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	for _, item := range items {
		if err := audio.Delete(ctx, item.key); err == nil {
			_, _ = s.db.ExecContext(ctx, `DELETE FROM buddy_audio_cleanup_queue WHERE object_key=$1`, item.key)
			continue
		}
		attempt := item.attempts + 1
		delay := time.Second * time.Duration(1<<min(attempt, 10))
		_, _ = s.db.ExecContext(ctx, `UPDATE buddy_audio_cleanup_queue SET attempts=$2,next_attempt_at=$3,last_error='private object cleanup failed' WHERE object_key=$1`, item.key, attempt, time.Now().UTC().Add(delay))
	}
	return nil
}

func (s *PostgresWorkspaceStore) CompleteAudioCleanup(ctx context.Context, key string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM buddy_audio_cleanup_queue WHERE object_key=$1`, key)
	return err
}

func newStoredID() (string, error) { return newAccountID() }

func (s *PostgresWorkspaceStore) CreateSavedConversation(ctx context.Context, owner, title string, messages []NewSavedMessage) (SavedConversation, error) {
	if len(messages) == 0 || len(messages) > maxHistoryMsgs || len(messages)%2 != 0 {
		return SavedConversation{}, errInvalidConversation
	}
	id, err := newStoredID()
	if err != nil {
		return SavedConversation{}, err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return SavedConversation{}, errors.New("begin conversation save")
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, `INSERT INTO buddy_conversations(id, owner_id, title, state) VALUES($1,$2,$3,'active')`, id, owner, title); err != nil {
		return SavedConversation{}, errors.New("save conversation")
	}
	result := SavedConversation{ID: id, Title: title, Messages: make([]SavedMessage, 0, len(messages))}
	for i, message := range messages {
		if message.Role != []string{"user", "buddy"}[i%2] || strings.TrimSpace(message.Text) == "" || len(message.Text) > maxHistoryText || (message.Role == "user" && message.AudioKey == "") {
			return SavedConversation{}, errInvalidConversation
		}
		messageID, idErr := newStoredID()
		if idErr != nil {
			return SavedConversation{}, idErr
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO buddy_messages(id,conversation_id,owner_id,sequence,role,text,audio_object_key,audio_content_type) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, messageID, id, owner, i+1, message.Role, message.Text, nullableString(message.AudioKey), nullableString(message.AudioType))
		if err != nil {
			return SavedConversation{}, errors.New("save ordered conversation message")
		}
		result.Messages = append(result.Messages, SavedMessage{ID: messageID, Role: message.Role, Text: message.Text, Sequence: int64(i + 1), HasAudio: message.AudioKey != ""})
	}
	if err := tx.Commit(); err != nil {
		return SavedConversation{}, errors.New("commit conversation save")
	}
	return s.GetSavedConversation(ctx, owner, id)
}

func (s *PostgresWorkspaceStore) ListSavedConversations(ctx context.Context, owner string) ([]SavedConversation, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id,title,created_at,updated_at FROM buddy_conversations WHERE owner_id=$1 AND state='active' ORDER BY updated_at DESC,id`, owner)
	if err != nil {
		return nil, errors.New("list conversations")
	}
	defer rows.Close()
	items := []SavedConversation{}
	for rows.Next() {
		var c SavedConversation
		if err := rows.Scan(&c.ID, &c.Title, &c.CreatedAt, &c.UpdatedAt); err != nil {
			return nil, errors.New("read conversation list")
		}
		items = append(items, c)
	}
	return items, rows.Err()
}

func (s *PostgresWorkspaceStore) GetSavedConversation(ctx context.Context, owner, id string) (SavedConversation, error) {
	var c SavedConversation
	err := s.db.QueryRowContext(ctx, `SELECT id,title,created_at,updated_at FROM buddy_conversations WHERE id=$1 AND owner_id=$2 AND state='active'`, id, owner).Scan(&c.ID, &c.Title, &c.CreatedAt, &c.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return c, errPrivateResourceNotFound
	}
	if err != nil {
		return c, errors.New("read conversation")
	}
	rows, err := s.db.QueryContext(ctx, `SELECT id,role,text,sequence,audio_object_key,audio_content_type,created_at FROM buddy_messages WHERE conversation_id=$1 AND owner_id=$2 ORDER BY sequence`, id, owner)
	if err != nil {
		return c, errors.New("read conversation messages")
	}
	defer rows.Close()
	c.Messages = []SavedMessage{}
	for rows.Next() {
		var m SavedMessage
		if err := rows.Scan(&m.ID, &m.Role, &m.Text, &m.Sequence, &m.AudioKey, &m.AudioType, &m.CreatedAt); err != nil {
			return c, errors.New("read conversation message")
		}
		m.HasAudio = m.AudioKey != ""
		c.Messages = append(c.Messages, m)
	}
	return c, rows.Err()
}

func (s *PostgresWorkspaceStore) AppendSavedTurn(ctx context.Context, owner, conversationID, transcript, reply, audioKey, audioType, partnerID string) ([]SavedMessage, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, errors.New("begin saved turn")
	}
	defer tx.Rollback()
	var sequence int64
	var state string
	err = tx.QueryRowContext(ctx, `SELECT state FROM buddy_conversations WHERE id=$1 AND owner_id=$2 FOR UPDATE`, conversationID, owner).Scan(&state)
	if err != nil || state != "active" {
		return nil, errPrivateResourceNotFound
	}
	if err = tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(sequence),0) FROM buddy_messages WHERE conversation_id=$1 AND owner_id=$2`, conversationID, owner).Scan(&sequence); err != nil {
		return nil, errors.New("read saved conversation order")
	}
	userID, err := newStoredID()
	if err != nil {
		return nil, err
	}
	buddyID, err := newStoredID()
	if err != nil {
		return nil, err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO buddy_messages(id,conversation_id,owner_id,sequence,role,text,audio_object_key,audio_content_type) VALUES($1,$2,$3,$4,'user',$5,$6,$7),($8,$2,$3,$9,'buddy',$10,NULL,NULL)`, userID, conversationID, owner, sequence+1, transcript, audioKey, audioType, buddyID, sequence+2, reply)
	if err != nil {
		return nil, errors.New("append saved turn")
	}
	if _, err = tx.ExecContext(ctx, `UPDATE buddy_conversations SET updated_at=CURRENT_TIMESTAMP WHERE id=$1 AND owner_id=$2 AND state='active'`, conversationID, owner); err != nil {
		return nil, errors.New("update saved conversation")
	}
	if err = tx.Commit(); err != nil {
		return nil, errors.New("commit saved turn")
	}
	return []SavedMessage{{ID: userID, Role: "user", Text: transcript, Sequence: sequence + 1, HasAudio: true}, {ID: buddyID, Role: "buddy", Text: reply, Sequence: sequence + 2}}, nil
}

func (s *PostgresWorkspaceStore) SavedAudio(ctx context.Context, owner, conversationID, messageID string) (string, string, error) {
	var key, contentType string
	err := s.db.QueryRowContext(ctx, `SELECT m.audio_object_key,m.audio_content_type FROM buddy_messages m JOIN buddy_conversations c ON c.id=m.conversation_id AND c.owner_id=m.owner_id WHERE m.id=$1 AND m.conversation_id=$2 AND m.owner_id=$3 AND m.role='user' AND m.audio_object_key IS NOT NULL AND c.state='active'`, messageID, conversationID, owner).Scan(&key, &contentType)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", errPrivateResourceNotFound
	}
	if err != nil {
		return "", "", errors.New("read private audio reference")
	}
	return key, contentType, nil
}

func (s *PostgresWorkspaceStore) DeleteSavedConversation(ctx context.Context, owner, id string) ([]string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, errors.New("begin conversation deletion")
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `SELECT audio_object_key FROM buddy_messages WHERE conversation_id=$1 AND owner_id=$2 AND audio_object_key IS NOT NULL`, id, owner)
	if err != nil {
		return nil, errors.New("collect private audio")
	}
	keys := []string{}
	for rows.Next() {
		var key string
		if err := rows.Scan(&key); err != nil {
			rows.Close()
			return nil, errors.New("collect private audio")
		}
		keys = append(keys, key)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()
	result, err := tx.ExecContext(ctx, `UPDATE buddy_conversations SET state='deleted',updated_at=CURRENT_TIMESTAMP WHERE id=$1 AND owner_id=$2 AND state='active'`, id, owner)
	if err != nil {
		return nil, errors.New("revoke conversation")
	}
	n, _ := result.RowsAffected()
	if n == 0 {
		return nil, errPrivateResourceNotFound
	}
	for _, key := range keys {
		if _, err := tx.ExecContext(ctx, `INSERT INTO buddy_audio_cleanup_queue(object_key) VALUES($1) ON CONFLICT DO NOTHING`, key); err != nil {
			return nil, errors.New("queue private audio cleanup")
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, errors.New("commit conversation deletion")
	}
	return keys, nil
}

func (s *PostgresWorkspaceStore) SetMemoryEnabled(ctx context.Context, owner string, enabled bool) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO buddy_memory_settings(owner_id,memory_enabled,updated_at) VALUES($1,$2,CURRENT_TIMESTAMP) ON CONFLICT(owner_id) DO UPDATE SET memory_enabled=EXCLUDED.memory_enabled,updated_at=CURRENT_TIMESTAMP`, owner, enabled)
	if err != nil {
		return errors.New("save memory setting")
	}
	return nil
}

func (s *PostgresWorkspaceStore) Memory(ctx context.Context, owner string) (MemoryState, error) {
	state := MemoryState{Facts: []MemoryFact{}}
	err := s.db.QueryRowContext(ctx, `SELECT memory_enabled FROM buddy_memory_settings WHERE owner_id=$1`, owner).Scan(&state.Enabled)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return state, errors.New("read memory setting")
	}
	rows, err := s.db.QueryContext(ctx, `SELECT id,value,source_quote,created_at,updated_at FROM buddy_memory_facts WHERE owner_id=$1 ORDER BY created_at,id`, owner)
	if err != nil {
		return state, errors.New("read memory facts")
	}
	defer rows.Close()
	for rows.Next() {
		var f MemoryFact
		if err := rows.Scan(&f.ID, &f.Value, &f.SourceQuote, &f.CreatedAt, &f.UpdatedAt); err != nil {
			return state, errors.New("read memory fact")
		}
		state.Facts = append(state.Facts, f)
	}
	return state, rows.Err()
}

func (s *PostgresWorkspaceStore) UpsertMemoryFact(ctx context.Context, owner, value, quote, source string) (MemoryFact, error) {
	var f MemoryFact
	err := s.db.QueryRowContext(ctx, `SELECT id FROM buddy_memory_facts WHERE owner_id=$1 AND lower(value)=lower($2) LIMIT 1`, owner, value).Scan(&f.ID)
	if err == nil {
		err = s.db.QueryRowContext(ctx, `UPDATE buddy_memory_facts SET source_quote=$3,source_text=$4,updated_at=CURRENT_TIMESTAMP WHERE owner_id=$1 AND id=$2 RETURNING id,value,source_quote,created_at,updated_at`, owner, f.ID, quote, source).Scan(&f.ID, &f.Value, &f.SourceQuote, &f.CreatedAt, &f.UpdatedAt)
		return f, err
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return f, errors.New("find memory fact")
	}
	id, e := newStoredID()
	if e != nil {
		return f, e
	}
	err = s.db.QueryRowContext(ctx, `INSERT INTO buddy_memory_facts(id,owner_id,value,source_quote,source_text) VALUES($1,$2,$3,$4,$5) RETURNING id,value,source_quote,created_at,updated_at`, id, owner, value, quote, source).Scan(&f.ID, &f.Value, &f.SourceQuote, &f.CreatedAt, &f.UpdatedAt)
	if err != nil {
		return f, errors.New("save memory fact")
	}
	return f, nil
}

func (s *PostgresWorkspaceStore) UpdateMemoryFact(ctx context.Context, owner, id, value string) (MemoryFact, error) {
	var f MemoryFact
	err := s.db.QueryRowContext(ctx, `UPDATE buddy_memory_facts SET value=$3,updated_at=CURRENT_TIMESTAMP WHERE owner_id=$1 AND id=$2 RETURNING id,value,source_quote,created_at,updated_at`, owner, id, value).Scan(&f.ID, &f.Value, &f.SourceQuote, &f.CreatedAt, &f.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return f, errPrivateResourceNotFound
	}
	if err != nil {
		return f, errors.New("update memory fact")
	}
	return f, nil
}
func (s *PostgresWorkspaceStore) DeleteMemoryFact(ctx context.Context, owner, id string) error {
	r, e := s.db.ExecContext(ctx, `DELETE FROM buddy_memory_facts WHERE owner_id=$1 AND id=$2`, owner, id)
	if e != nil {
		return errors.New("delete memory fact")
	}
	n, _ := r.RowsAffected()
	if n == 0 {
		return errPrivateResourceNotFound
	}
	return nil
}

func (s *PostgresWorkspaceStore) SaveConversationReview(ctx context.Context, owner, id string, review ConversationReview) error {
	encoded, err := json.Marshal(review)
	if err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return errors.New("begin review snapshot")
	}
	defer tx.Rollback()
	var exists bool
	err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM buddy_conversations WHERE id=$1 AND owner_id=$2 AND state='active')`, id, owner).Scan(&exists)
	if err != nil || !exists {
		return errPrivateResourceNotFound
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO buddy_review_snapshots(conversation_id,owner_id,review_json) VALUES($1,$2,$3) ON CONFLICT(conversation_id) DO UPDATE SET review_json=EXCLUDED.review_json,updated_at=CURRENT_TIMESTAMP`, id, owner, encoded); err != nil {
		return errors.New("save review snapshot")
	}
	if _, err = tx.ExecContext(ctx, `DELETE FROM buddy_review_findings WHERE conversation_id=$1`, id); err != nil {
		return errors.New("replace review findings")
	}
	for _, f := range review.Corrections {
		if _, err = tx.ExecContext(ctx, `INSERT INTO buddy_review_findings(conversation_id,owner_id,finding_id,category,source_message_id,quote) VALUES($1,$2,$3,$4,$5,$6)`, id, owner, f.ID, f.Category, f.SourceMessageID, f.Quote); err != nil {
			return fmt.Errorf("save review finding: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return errors.New("commit review snapshot")
	}
	return nil
}

func (s *PostgresWorkspaceStore) ErrorStatistics(ctx context.Context, owner string) ([]ErrorCategoryStatistics, error) {
	snapshots, err := s.loadSnapshots(ctx, owner)
	if err != nil {
		return nil, err
	}
	return aggregateSavedReviewStatistics(owner, snapshots), nil
}

func (s *PostgresWorkspaceStore) loadSnapshots(ctx context.Context, owner string) ([]SavedReviewSnapshot, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT c.id,rs.review_json FROM buddy_conversations c JOIN buddy_review_snapshots rs ON rs.conversation_id=c.id AND rs.owner_id=c.owner_id WHERE c.owner_id=$1 AND c.state='active' ORDER BY c.id`, owner)
	if err != nil {
		return nil, errors.New("load saved reviews")
	}
	defer rows.Close()
	type raw struct {
		id     string
		review []byte
	}
	list := []raw{}
	for rows.Next() {
		var x raw
		if err := rows.Scan(&x.id, &x.review); err != nil {
			return nil, err
		}
		list = append(list, x)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	result := make([]SavedReviewSnapshot, 0, len(list))
	for _, x := range list {
		c, err := s.GetSavedConversation(ctx, owner, x.id)
		if err != nil {
			return nil, err
		}
		var review ConversationReview
		if err := json.Unmarshal(x.review, &review); err != nil {
			return nil, errors.New("decode saved review")
		}
		turns := make([]ReviewTurn, 0, len(c.Messages))
		for _, m := range c.Messages {
			turns = append(turns, ReviewTurn{ID: m.ID, Role: m.Role, Text: m.Text})
		}
		result = append(result, SavedReviewSnapshot{OwnerAccountID: owner, ConversationID: x.id, Saved: true, Turns: turns, Review: &review})
	}
	return result, nil
}

func (s *PostgresWorkspaceStore) ErrorSources(ctx context.Context, owner, category string) ([]ErrorSource, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT f.category,f.finding_id,f.conversation_id,f.source_message_id,f.quote FROM buddy_review_findings f JOIN buddy_conversations c ON c.id=f.conversation_id AND c.owner_id=f.owner_id JOIN buddy_review_snapshots rs ON rs.conversation_id=f.conversation_id AND rs.owner_id=f.owner_id WHERE f.owner_id=$1 AND f.category=$2 AND c.state='active' ORDER BY c.updated_at DESC,f.finding_id`, owner, category)
	if err != nil {
		return nil, errors.New("load error sources")
	}
	defer rows.Close()
	out := []ErrorSource{}
	for rows.Next() {
		var x ErrorSource
		if err := rows.Scan(&x.Category, &x.FindingID, &x.ConversationID, &x.SourceMessageID, &x.Quote); err != nil {
			return nil, err
		}
		out = append(out, x)
	}
	return out, rows.Err()
}

func nullableString(s string) any {
	if s == "" {
		return nil
	}
	return s
}
