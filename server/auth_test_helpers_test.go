package main

import (
	"context"
	"errors"
	"sort"
	"sync"
	"time"
)

type fakeAccountStore struct {
	mu           sync.Mutex
	transactions map[string]AuthTransaction
	accounts     map[string]Account
	identities   map[string]string
	sessions     map[string]BuddySession
	failLookups  bool
	failedWrites bool
}

func newFakeAccountStore() *fakeAccountStore {
	return &fakeAccountStore{
		transactions: make(map[string]AuthTransaction),
		accounts:     make(map[string]Account),
		identities:   make(map[string]string),
		sessions:     make(map[string]BuddySession),
	}
}

func (s *fakeAccountStore) SaveAuthTransaction(_ context.Context, transaction AuthTransaction) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failedWrites {
		return errors.New("fake write failure")
	}
	if _, exists := s.transactions[transaction.StateHash]; exists {
		return errors.New("duplicate state")
	}
	s.transactions[transaction.StateHash] = transaction
	return nil
}

func (s *fakeAccountStore) ConsumeAuthTransaction(_ context.Context, stateHash string) (AuthTransaction, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	transaction, exists := s.transactions[stateHash]
	if !exists {
		return AuthTransaction{}, errInvalidAuthState
	}
	delete(s.transactions, stateHash)
	return transaction, nil
}

func (s *fakeAccountStore) FindOrCreateAccount(_ context.Context, issuer, subject, email, displayName string) (Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := issuer + "\x00" + subject
	accountID, exists := s.identities[key]
	if !exists {
		id, err := newAccountID()
		if err != nil {
			return Account{}, err
		}
		accountID = id
		s.identities[key] = accountID
		s.accounts[accountID] = Account{ID: accountID, ResponseDifficulty: "simple", ConversationPartner: "teacher"}
	}
	account := s.accounts[accountID]
	account.Email = email
	account.DisplayName = displayName
	s.accounts[accountID] = account
	return account, nil
}

func (s *fakeAccountStore) CreateSession(_ context.Context, session BuddySession) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failedWrites {
		return errors.New("fake write failure")
	}
	s.sessions[session.SessionHash] = session
	return nil
}

func (s *fakeAccountStore) LookupSession(_ context.Context, sessionHash string, now time.Time) (BuddySession, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failLookups {
		return BuddySession{}, errors.New("fake lookup failure")
	}
	session, exists := s.sessions[sessionHash]
	if !exists || session.ExpiresAt.Before(now) || session.RevokedAt != nil {
		return BuddySession{}, errInvalidSession
	}
	return session, nil
}

func (s *fakeAccountStore) RevokeSession(_ context.Context, sessionHash string, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	session, exists := s.sessions[sessionHash]
	if !exists || session.RevokedAt != nil {
		return errInvalidSession
	}
	session.RevokedAt = &now
	s.sessions[sessionHash] = session
	return nil
}

func (s *fakeAccountStore) GetAccount(_ context.Context, accountID string) (Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	account, exists := s.accounts[accountID]
	if !exists {
		return Account{}, errAccountNotFound
	}
	return account, nil
}

func (s *fakeAccountStore) UpdateAccountSettings(_ context.Context, accountID, difficulty, partner string, _ time.Time) (Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	account, exists := s.accounts[accountID]
	if !exists {
		return Account{}, errAccountNotFound
	}
	account.ResponseDifficulty = difficulty
	account.ConversationPartner = partner
	s.accounts[accountID] = account
	return account, nil
}

func (s *fakeAccountStore) accountCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.accounts)
}

func (s *fakeAccountStore) sortedAccountIDs() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	ids := make([]string, 0, len(s.accounts))
	for id := range s.accounts {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}
