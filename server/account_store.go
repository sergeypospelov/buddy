package main

import (
	"context"
	"errors"
	"time"
)

var (
	errInvalidAuthState = errors.New("invalid or expired sign-in state")
	errInvalidSession   = errors.New("invalid or expired Buddy session")
	errAccountNotFound  = errors.New("account not found")
)

type Account struct {
	ID                  string `json:"id"`
	Email               string `json:"email"`
	DisplayName         string `json:"display_name"`
	ResponseDifficulty  string `json:"response_difficulty"`
	ConversationPartner string `json:"conversation_partner"`
}

type AuthTransaction struct {
	StateHash     string
	Flow          string
	Nonce         string
	CodeVerifier  string
	CodeChallenge string
	RedirectURI   string
	CreatedAt     time.Time
	ExpiresAt     time.Time
}

type BuddySession struct {
	SessionHash string
	CSRFHash    string
	AccountID   string
	CreatedAt   time.Time
	ExpiresAt   time.Time
	RevokedAt   *time.Time
}

type AccountStore interface {
	SaveAuthTransaction(context.Context, AuthTransaction) error
	ConsumeAuthTransaction(context.Context, string) (AuthTransaction, error)
	FindOrCreateAccount(context.Context, string, string, string, string) (Account, error)
	CreateSession(context.Context, BuddySession) error
	LookupSession(context.Context, string, time.Time) (BuddySession, error)
	RevokeSession(context.Context, string, time.Time) error
	GetAccount(context.Context, string) (Account, error)
	UpdateAccountSettings(context.Context, string, string, string, time.Time) (Account, error)
}
