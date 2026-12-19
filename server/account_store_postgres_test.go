package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"os"
	"strings"
	"testing"
	"time"
)

func TestAccountMigrationDefinesCanonicalIdentityAndHashedSessionStorage(t *testing.T) {
	data, err := accountMigrations.ReadFile("migrations/0001_account_authentication.sql")
	if err != nil {
		t.Fatal(err)
	}
	sql := string(data)
	for _, required := range []string{
		"CREATE TABLE IF NOT EXISTS buddy_accounts",
		"CREATE TABLE IF NOT EXISTS buddy_external_identities",
		"PRIMARY KEY (issuer, subject)",
		"CREATE TABLE IF NOT EXISTS buddy_account_settings",
		"CREATE TABLE IF NOT EXISTS buddy_auth_transactions",
		"state_hash TEXT PRIMARY KEY",
		"CREATE TABLE IF NOT EXISTS buddy_sessions",
		"session_hash TEXT PRIMARY KEY",
		"csrf_hash TEXT NOT NULL",
		"expires_at TIMESTAMPTZ NOT NULL",
		"revoked_at TIMESTAMPTZ",
	} {
		if !strings.Contains(sql, required) {
			t.Errorf("migration missing %q", required)
		}
	}
	if strings.Contains(strings.ToLower(sql), "email text unique") || strings.Contains(strings.ToLower(sql), "email text not null unique") {
		t.Fatal("email must not be a unique account key")
	}
	if strings.Contains(strings.ToLower(sql), "microphone") {
		t.Fatal("device-specific microphone selection must stay local")
	}
}

func TestAccountMigrationSplitsIntoSingleExecutableStatements(t *testing.T) {
	data, err := accountMigrations.ReadFile("migrations/0001_account_authentication.sql")
	if err != nil {
		t.Fatal(err)
	}
	statements := splitMigrationStatements(string(data))
	if len(statements) != 9 {
		t.Fatalf("expected 9 individual migration statements, got %d", len(statements))
	}
	for i, statement := range statements {
		if strings.Contains(statement, ";") {
			t.Errorf("migration statement %d contains multiple commands: %q", i+1, statement)
		}
	}
}

func TestPostgresAccountStoreRepository(t *testing.T) {
	databaseURL := strings.TrimSpace(os.Getenv("DATABASE_URL"))
	if databaseURL == "" {
		t.Skip("DATABASE_URL is not configured; PostgreSQL is unavailable in this environment")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	store, err := OpenPostgresAccountStore(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	var unique [24]byte
	if _, err := rand.Read(unique[:]); err != nil {
		t.Fatal(err)
	}
	seed := base64.RawURLEncoding.EncodeToString(unique[:])
	issuer := "https://account-auth-test.invalid/" + seed
	subject := "subject-" + seed
	stateHash := hashOpaqueToken("state-" + seed)
	sessionHash := hashOpaqueToken("session-" + seed)
	csrfHash := hashOpaqueToken("csrf-" + seed)
	createdAccount, err := store.FindOrCreateAccount(ctx, issuer, subject, "old@example.test", "Test User")
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		_, _ = store.db.ExecContext(context.Background(), `DELETE FROM buddy_accounts WHERE id = $1`, createdAccount.ID)
		_, _ = store.db.ExecContext(context.Background(), `DELETE FROM buddy_auth_transactions WHERE state_hash = $1`, stateHash)
	}()

	resumedAccount, err := store.FindOrCreateAccount(ctx, issuer, subject, "new@example.test", "Updated Test User")
	if err != nil {
		t.Fatal(err)
	}
	if resumedAccount.ID != createdAccount.ID || resumedAccount.Email != "new@example.test" || resumedAccount.DisplayName != "Updated Test User" {
		t.Fatalf("(issuer, subject) identity did not resume the account: first=%+v resumed=%+v", createdAccount, resumedAccount)
	}

	updated, err := store.UpdateAccountSettings(ctx, createdAccount.ID, "advanced", "barista", time.Now().UTC())
	if err != nil || updated.ResponseDifficulty != "advanced" || updated.ConversationPartner != "barista" {
		t.Fatalf("portable account settings did not persist: account=%+v err=%v", updated, err)
	}

	transaction := AuthTransaction{
		StateHash: stateHash, Flow: "web", Nonce: "nonce-" + seed, CodeVerifier: "verifier-" + seed,
		CodeChallenge: "challenge-" + seed, RedirectURI: "https://buddy.example/v1/auth/callback",
		CreatedAt: time.Now().UTC(), ExpiresAt: time.Now().Add(time.Minute).UTC(),
	}
	if err := store.SaveAuthTransaction(ctx, transaction); err != nil {
		t.Fatal(err)
	}
	consumed, err := store.ConsumeAuthTransaction(ctx, stateHash)
	if err != nil || consumed.StateHash != stateHash {
		t.Fatalf("one-time transaction not consumed: transaction=%+v err=%v", consumed, err)
	}
	if _, err := store.ConsumeAuthTransaction(ctx, stateHash); err != errInvalidAuthState {
		t.Fatalf("replayed auth transaction error=%v", err)
	}

	session := BuddySession{SessionHash: sessionHash, CSRFHash: csrfHash, AccountID: createdAccount.ID, CreatedAt: time.Now().UTC(), ExpiresAt: time.Now().Add(time.Minute).UTC()}
	if err := store.CreateSession(ctx, session); err != nil {
		t.Fatal(err)
	}
	loaded, err := store.LookupSession(ctx, sessionHash, time.Now().UTC())
	if err != nil || loaded.AccountID != createdAccount.ID || loaded.SessionHash != sessionHash || loaded.CSRFHash != csrfHash {
		t.Fatalf("hashed session record did not persist: session=%+v err=%v", loaded, err)
	}
	if err := store.RevokeSession(ctx, sessionHash, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	if _, err := store.LookupSession(ctx, sessionHash, time.Now().UTC()); err != errInvalidSession {
		t.Fatalf("revoked session remained usable: %v", err)
	}
}
