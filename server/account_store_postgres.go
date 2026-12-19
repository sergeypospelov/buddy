package main

import (
	"context"
	"database/sql"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"sort"
	"strings"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
)

//go:embed migrations/*.sql
var accountMigrations embed.FS

type PostgresAccountStore struct {
	db *sql.DB
}

func OpenPostgresAccountStore(ctx context.Context, databaseURL string) (*PostgresAccountStore, error) {
	db, err := sql.Open("pgx", databaseURL)
	if err != nil {
		return nil, errors.New("open account database")
	}
	if err := db.PingContext(ctx); err != nil {
		_ = db.Close()
		return nil, errors.New("connect to account database")
	}
	store := &PostgresAccountStore{db: db}
	if err := store.ApplyMigrations(ctx); err != nil {
		_ = db.Close()
		return nil, err
	}
	return store, nil
}

func (s *PostgresAccountStore) Close() error {
	return s.db.Close()
}

func (s *PostgresAccountStore) ApplyMigrations(ctx context.Context) error {
	entries, err := fs.Glob(accountMigrations, "migrations/*.sql")
	if err != nil {
		return fmt.Errorf("list account migrations: %w", err)
	}
	sort.Strings(entries)
	transaction, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin account migrations: %w", err)
	}
	defer transaction.Rollback()
	for _, name := range entries {
		query, err := accountMigrations.ReadFile(name)
		if err != nil {
			return fmt.Errorf("read migration %s: %w", name, err)
		}
		for _, statement := range splitMigrationStatements(string(query)) {
			if _, err := transaction.ExecContext(ctx, statement); err != nil {
				return fmt.Errorf("apply migration %s: %w", name, err)
			}
		}
	}
	if err := transaction.Commit(); err != nil {
		return fmt.Errorf("commit account migrations: %w", err)
	}
	return nil
}

func splitMigrationStatements(source string) []string {
	parts := strings.Split(source, ";")
	statements := make([]string, 0, len(parts))
	for _, part := range parts {
		if statement := strings.TrimSpace(part); statement != "" {
			statements = append(statements, statement)
		}
	}
	return statements
}

func (s *PostgresAccountStore) SaveAuthTransaction(ctx context.Context, transaction AuthTransaction) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO buddy_auth_transactions
			(state_hash, flow, nonce, code_verifier, code_challenge, redirect_uri, created_at, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
		transaction.StateHash, transaction.Flow, transaction.Nonce, transaction.CodeVerifier,
		transaction.CodeChallenge, transaction.RedirectURI, transaction.CreatedAt, transaction.ExpiresAt,
	)
	if err != nil {
		return errors.New("save one-time sign-in transaction")
	}
	return nil
}

func (s *PostgresAccountStore) ConsumeAuthTransaction(ctx context.Context, stateHash string) (AuthTransaction, error) {
	var transaction AuthTransaction
	err := s.db.QueryRowContext(ctx, `
		DELETE FROM buddy_auth_transactions
		WHERE state_hash = $1
		RETURNING state_hash, flow, nonce, code_verifier, code_challenge, redirect_uri, created_at, expires_at`, stateHash,
	).Scan(&transaction.StateHash, &transaction.Flow, &transaction.Nonce, &transaction.CodeVerifier,
		&transaction.CodeChallenge, &transaction.RedirectURI, &transaction.CreatedAt, &transaction.ExpiresAt)
	if errors.Is(err, sql.ErrNoRows) {
		return AuthTransaction{}, errInvalidAuthState
	}
	if err != nil {
		return AuthTransaction{}, errors.New("consume one-time sign-in transaction")
	}
	return transaction, nil
}

func (s *PostgresAccountStore) FindOrCreateAccount(ctx context.Context, issuer, subject, email, displayName string) (Account, error) {
	transaction, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Account{}, errors.New("begin account transaction")
	}
	defer transaction.Rollback()
	identityKey := issuer + "\x00" + subject
	if _, err := transaction.ExecContext(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, identityKey); err != nil {
		return Account{}, errors.New("lock external identity")
	}
	var accountID string
	err = transaction.QueryRowContext(ctx, `
		SELECT account_id FROM buddy_external_identities WHERE issuer = $1 AND subject = $2`, issuer, subject,
	).Scan(&accountID)
	if errors.Is(err, sql.ErrNoRows) {
		accountID, err = newAccountID()
		if err != nil {
			return Account{}, errors.New("create account identifier")
		}
		if _, err = transaction.ExecContext(ctx, `
			INSERT INTO buddy_accounts (id, email, display_name) VALUES ($1, $2, $3)`, accountID, email, displayName); err != nil {
			return Account{}, errors.New("create account")
		}
		if _, err = transaction.ExecContext(ctx, `
			INSERT INTO buddy_external_identities (issuer, subject, account_id) VALUES ($1, $2, $3)`, issuer, subject, accountID); err != nil {
			return Account{}, errors.New("link verified external identity")
		}
		if _, err = transaction.ExecContext(ctx, `
			INSERT INTO buddy_account_settings (account_id) VALUES ($1)`, accountID); err != nil {
			return Account{}, errors.New("initialize account settings")
		}
	} else if err != nil {
		return Account{}, errors.New("find verified external identity")
	} else {
		if _, err := transaction.ExecContext(ctx, `
			UPDATE buddy_accounts SET email = $2, display_name = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, accountID, email, displayName); err != nil {
			return Account{}, errors.New("update account profile")
		}
	}
	if err := transaction.Commit(); err != nil {
		return Account{}, errors.New("commit account transaction")
	}
	return s.GetAccount(ctx, accountID)
}

func (s *PostgresAccountStore) CreateSession(ctx context.Context, session BuddySession) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO buddy_sessions (session_hash, csrf_hash, account_id, created_at, expires_at)
		VALUES ($1, $2, $3, $4, $5)`, session.SessionHash, session.CSRFHash,
		session.AccountID, session.CreatedAt, session.ExpiresAt,
	)
	if err != nil {
		return errors.New("create Buddy session")
	}
	return nil
}

func (s *PostgresAccountStore) LookupSession(ctx context.Context, sessionHash string, now time.Time) (BuddySession, error) {
	var session BuddySession
	err := s.db.QueryRowContext(ctx, `
		SELECT session_hash, csrf_hash, account_id, created_at, expires_at
		FROM buddy_sessions
		WHERE session_hash = $1 AND revoked_at IS NULL AND expires_at > $2`, sessionHash, now,
	).Scan(&session.SessionHash, &session.CSRFHash, &session.AccountID, &session.CreatedAt, &session.ExpiresAt)
	if errors.Is(err, sql.ErrNoRows) {
		return BuddySession{}, errInvalidSession
	}
	if err != nil {
		return BuddySession{}, errors.New("load Buddy session")
	}
	return session, nil
}

func (s *PostgresAccountStore) RevokeSession(ctx context.Context, sessionHash string, now time.Time) error {
	result, err := s.db.ExecContext(ctx, `
		UPDATE buddy_sessions SET revoked_at = $2 WHERE session_hash = $1 AND revoked_at IS NULL`, sessionHash, now,
	)
	if err != nil {
		return errors.New("revoke Buddy session")
	}
	if count, err := result.RowsAffected(); err == nil && count == 0 {
		return errInvalidSession
	}
	return nil
}

func (s *PostgresAccountStore) GetAccount(ctx context.Context, accountID string) (Account, error) {
	account, err := scanAccount(s.db.QueryRowContext(ctx, `
		SELECT a.id, a.email, a.display_name, s.response_difficulty, s.conversation_partner
		FROM buddy_accounts a JOIN buddy_account_settings s ON s.account_id = a.id
		WHERE a.id = $1`, accountID))
	return account, mapAccountReadError(err)
}

func (s *PostgresAccountStore) UpdateAccountSettings(ctx context.Context, accountID, difficulty, partner string, now time.Time) (Account, error) {
	if difficulty != "simple" && difficulty != "advanced" {
		return Account{}, errors.New("invalid response difficulty")
	}
	if strings.TrimSpace(partner) == "" || len(partner) > 32 {
		return Account{}, errors.New("invalid conversation partner")
	}
	result, err := s.db.ExecContext(ctx, `
		UPDATE buddy_account_settings SET response_difficulty = $2, conversation_partner = $3, updated_at = $4
		WHERE account_id = $1`, accountID, difficulty, partner, now)
	if err != nil {
		return Account{}, errors.New("update account settings")
	}
	if count, err := result.RowsAffected(); err == nil && count == 0 {
		return Account{}, errAccountNotFound
	}
	return s.GetAccount(ctx, accountID)
}

type rowScanner interface {
	Scan(...any) error
}

func scanAccount(row rowScanner) (Account, error) {
	var account Account
	err := row.Scan(&account.ID, &account.Email, &account.DisplayName, &account.ResponseDifficulty, &account.ConversationPartner)
	return account, err
}

func mapAccountReadError(err error) error {
	if errors.Is(err, sql.ErrNoRows) {
		return errAccountNotFound
	}
	if err != nil {
		return errors.New("load account")
	}
	return nil
}
