//go:build e2e

package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
)

type e2eFakeAI struct {
	lastHistory       []DialogueMessage
	mu                sync.Mutex
	retryTest         bool
	retryReply        bool
	retryFirst        bool
	attempt           int
	replyCalls        int
	reviewCalls       int
	reviewFails       int
	practiceCalls     int
	practiceEvalCalls int
	failedAudio       [sha256.Size]byte
	failedHistory     []DialogueMessage
	empty             bool
}

type e2eAccountStore struct {
	mu           sync.Mutex
	transactions map[string]AuthTransaction
	identities   map[string]string
	accounts     map[string]Account
	sessions     map[string]BuddySession
	workspace    *e2eWorkspaceStore
	audio        *e2ePrivateAudioStore
}

func newE2EAccountStore() *e2eAccountStore {
	return &e2eAccountStore{
		transactions: make(map[string]AuthTransaction),
		identities:   make(map[string]string),
		accounts:     make(map[string]Account),
		sessions:     make(map[string]BuddySession),
		workspace:    newE2EWorkspaceStore(),
		audio:        &e2ePrivateAudioStore{items: map[string][]byte{}},
	}
}

func (s *e2eAccountStore) Workspace() WorkspaceStore                { return s.workspace }
func (s *e2eAccountStore) TestPrivateAudioStore() PrivateAudioStore { return s.audio }

func (s *e2eAccountStore) SaveAuthTransaction(_ context.Context, transaction AuthTransaction) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, exists := s.transactions[transaction.StateHash]; exists {
		return errors.New("duplicate e2e state")
	}
	s.transactions[transaction.StateHash] = transaction
	return nil
}

func (s *e2eAccountStore) ConsumeAuthTransaction(_ context.Context, hash string) (AuthTransaction, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	transaction, exists := s.transactions[hash]
	if !exists {
		return AuthTransaction{}, errInvalidAuthState
	}
	delete(s.transactions, hash)
	return transaction, nil
}

func (s *e2eAccountStore) FindOrCreateAccount(_ context.Context, issuer, subject, email, displayName string) (Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	identity := issuer + "\x00" + subject
	accountID, exists := s.identities[identity]
	if !exists {
		var err error
		accountID, err = newAccountID()
		if err != nil {
			return Account{}, err
		}
		s.identities[identity] = accountID
		s.accounts[accountID] = Account{ID: accountID, ResponseDifficulty: "simple", ConversationPartner: "teacher"}
	}
	account := s.accounts[accountID]
	account.Email, account.DisplayName = email, displayName
	s.accounts[accountID] = account
	return account, nil
}

func (s *e2eAccountStore) CreateSession(_ context.Context, session BuddySession) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sessions[session.SessionHash] = session
	return nil
}

func (s *e2eAccountStore) LookupSession(_ context.Context, hash string, now time.Time) (BuddySession, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	session, exists := s.sessions[hash]
	if !exists || session.ExpiresAt.Before(now) || session.RevokedAt != nil {
		return BuddySession{}, errInvalidSession
	}
	return session, nil
}

func (s *e2eAccountStore) RevokeSession(_ context.Context, hash string, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	session, exists := s.sessions[hash]
	if !exists || session.RevokedAt != nil {
		return errInvalidSession
	}
	session.RevokedAt = &now
	s.sessions[hash] = session
	return nil
}

func (s *e2eAccountStore) GetAccount(_ context.Context, id string) (Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	account, exists := s.accounts[id]
	if !exists {
		return Account{}, errAccountNotFound
	}
	return account, nil
}

func (s *e2eAccountStore) UpdateAccountSettings(_ context.Context, id, difficulty, partner string, _ time.Time) (Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	account, exists := s.accounts[id]
	if !exists {
		return Account{}, errAccountNotFound
	}
	account.ResponseDifficulty, account.ConversationPartner = difficulty, partner
	s.accounts[id] = account
	return account, nil
}

type e2eOIDCTransaction struct {
	clientID, redirectURI, nonce, challenge string
	subject, email, displayName             string
	used                                    bool
}

type e2eOIDCClient struct {
	issuer       string
	mu           sync.Mutex
	transactions map[string]e2eOIDCTransaction
}

func (c *e2eOIDCClient) AuthorizationURL(clientID, redirectURI, state, nonce, challenge string) (string, error) {
	code := "fake-code-" + state
	c.mu.Lock()
	c.transactions[code] = e2eOIDCTransaction{clientID: clientID, redirectURI: redirectURI, nonce: nonce, challenge: challenge}
	c.mu.Unlock()
	query := url.Values{}
	query.Set("client_id", clientID)
	query.Set("redirect_uri", redirectURI)
	query.Set("response_type", "code")
	query.Set("state", state)
	query.Set("nonce", nonce)
	query.Set("code_challenge", challenge)
	query.Set("code_challenge_method", "S256")
	return "/__e2e/oidc/authorize?" + query.Encode(), nil
}

func (c *e2eOIDCClient) ExchangeCode(_ context.Context, clientID, _ string, code, redirectURI, verifier string) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	transaction, exists := c.transactions[code]
	if !exists || transaction.used || clientID != transaction.clientID || redirectURI != transaction.redirectURI || pkceChallenge(verifier) != transaction.challenge {
		return "", errors.New("fake OIDC code exchange rejected")
	}
	transaction.used = true
	c.transactions[code] = transaction
	return code, nil
}

func (c *e2eOIDCClient) VerifyIDToken(_ context.Context, rawIDToken, clientID, nonce string) (VerifiedIdentity, error) {
	c.mu.Lock()
	transaction, exists := c.transactions[rawIDToken]
	c.mu.Unlock()
	if !exists || !transaction.used || clientID != transaction.clientID || nonce != transaction.nonce {
		return VerifiedIdentity{}, errors.New("fake OIDC ID token rejected")
	}
	if transaction.subject == "" {
		transaction.subject = "e2e-google-subject"
	}
	if transaction.email == "" {
		transaction.email = "e2e@example.test"
	}
	if transaction.displayName == "" {
		transaction.displayName = "E2E Buddy User"
	}
	return VerifiedIdentity{Issuer: c.issuer, Subject: transaction.subject, Email: transaction.email, DisplayName: transaction.displayName}, nil
}

func (c *e2eOIDCClient) authorize(w http.ResponseWriter, r *http.Request) {
	state := r.URL.Query().Get("state")
	code := "fake-code-" + state
	c.mu.Lock()
	transaction, exists := c.transactions[code]
	c.mu.Unlock()
	if !exists || r.URL.Query().Get("client_id") != transaction.clientID || r.URL.Query().Get("redirect_uri") != transaction.redirectURI || r.URL.Query().Get("nonce") != transaction.nonce || r.URL.Query().Get("code_challenge") != transaction.challenge || r.URL.Query().Get("code_challenge_method") != "S256" {
		http.Error(w, "fake OIDC authorization rejected", http.StatusBadRequest)
		return
	}
	if cookie, err := r.Cookie("buddy_e2e_subject"); err == nil && validE2ESubject(cookie.Value) {
		transaction.subject = cookie.Value
		transaction.email = "e2e@example.test"
		transaction.displayName = "E2E " + cookie.Value
		if email, err := r.Cookie("buddy_e2e_email"); err == nil && validE2EEmail(email.Value) {
			transaction.email = email.Value
		}
		c.mu.Lock()
		c.transactions[code] = transaction
		c.mu.Unlock()
	}
	callback, err := url.Parse(transaction.redirectURI)
	if err != nil {
		http.Error(w, "fake OIDC callback rejected", http.StatusBadRequest)
		return
	}
	query := callback.Query()
	query.Set("state", state)
	query.Set("code", code)
	callback.RawQuery = query.Encode()
	http.Redirect(w, r, callback.String(), http.StatusSeeOther)
}

func validE2ESubject(subject string) bool {
	if subject == "" || len(subject) > 64 || strings.TrimSpace(subject) != subject {
		return false
	}
	for _, char := range subject {
		if !(char >= 'a' && char <= 'z' || char >= 'A' && char <= 'Z' || char >= '0' && char <= '9' || char == '-' || char == '_' || char == '.') {
			return false
		}
	}
	return true
}

func validE2EEmail(email string) bool {
	return len(email) <= 128 && !strings.ContainsAny(email, " \t\r\n") && strings.HasSuffix(email, "@example.test") && strings.Count(email, "@") == 1
}

func e2eAuthFromEnv() (*AuthService, bool) {
	if os.Getenv("BUDDY_E2E_AUTH") != "1" {
		return nil, false
	}
	origin := strings.TrimSpace(os.Getenv("BUDDY_E2E_PUBLIC_ORIGIN"))
	parsed, err := url.Parse(origin)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, false
	}
	config := AuthConfig{
		Issuer: "https://fake-oidc.buddy.invalid", WebClientID: "fake-web-client",
		WebClientSecret: "fake-web-secret", ElectronClientID: "fake-desktop-client",
		WebRedirectURL: origin + "/v1/auth/callback", PublicOrigin: origin,
		SessionCookie: defaultSessionCookie, CSRFCookie: defaultCSRFCookie,
		SessionTTL: time.Hour, CookieSecure: true, Enabled: true,
	}
	provider := &e2eOIDCClient{issuer: config.Issuer, transactions: make(map[string]e2eOIDCTransaction)}
	return NewAuthService(config, newE2EAccountStore(), provider), true
}

func registerE2EAuthRoutes(mux *http.ServeMux, client OIDCClient) {
	provider, ok := client.(*e2eOIDCClient)
	if !ok {
		return
	}
	mux.Handle("GET /__e2e/oidc/authorize", http.HandlerFunc(provider.authorize))
}

func (ai *e2eFakeAI) GeneratePractice(_ context.Context, finding PracticeFinding, target string, attempt int, _ string) (string, error) {
	ai.mu.Lock()
	ai.practiceCalls++
	ai.mu.Unlock()
	if finding.Category == "tense_consistency" && target == "past_tense" {
		if attempt > 1 {
			return "What did you do last weekend?", nil
		}
		return "Tell me about what you did yesterday.", nil
	}
	return "Describe one example that practices the selected skill.", nil
}

func (ai *e2eFakeAI) EvaluatePractice(_ context.Context, _ PracticeFinding, target, _ string, answer string, _ int) (PracticeFeedback, error) {
	ai.mu.Lock()
	ai.practiceCalls++
	ai.practiceEvalCalls++
	evalCall := ai.practiceEvalCalls
	ai.mu.Unlock()
	if strings.TrimSpace(answer) == "" {
		return PracticeFeedback{}, errors.New("empty answer")
	}
	status, explanation := "needs_practice", "Try using a past-tense verb for the completed event."
	if target != "past_tense" || practicePastVerbPattern.MatchString(answer) {
		status, explanation = "applied", "You used a past-tense form for the event."
	}
	if os.Getenv("BUDDY_E2E_PRACTICE_BAD_EVIDENCE_FIRST") == "1" && evalCall == 1 {
		return PracticeFeedback{TargetSkill: target, Status: status, EvidenceQuote: "unsupported provider quote", Explanation: explanation}, nil
	}
	return PracticeFeedback{TargetSkill: target, Status: status, EvidenceQuote: strings.TrimSpace(answer), Explanation: explanation}, nil
}

func (ai *e2eFakeAI) Transcribe(_ context.Context, audio []byte) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	if ai.retryTest {
		ai.attempt++
		if len(audio) == 0 {
			return "", errors.New("missing recording")
		}
		switch ai.attempt {
		case 2:
			ai.failedAudio = sha256.Sum256(audio)
		case 3:
			if sha256.Sum256(audio) != ai.failedAudio {
				return "", errors.New("recording changed on retry")
			}
		}
	}
	if ai.empty {
		return "", nil
	}
	if transcript := os.Getenv("BUDDY_E2E_TRANSCRIPT"); transcript != "" {
		return transcript, nil
	}
	if sequence := strings.Split(os.Getenv("BUDDY_E2E_TRANSCRIPTS"), "|"); len(sequence) > 0 && sequence[0] != "" {
		ai.attempt++
		index := ai.attempt - 1
		if index >= len(sequence) {
			index = len(sequence) - 1
		}
		return sequence[index], nil
	}
	return "I like to practice English", nil
}

func (ai *e2eFakeAI) TranscribeWords(_ context.Context, _ []byte) (WordTranscript, error) {
	avgLogProb, noSpeech := -0.1, 0.01
	if os.Getenv("BUDDY_E2E_WORDS_UNCERTAIN") == "1" {
		avgLogProb = -1.2
	}
	text := os.Getenv("BUDDY_E2E_WORDS_TEXT")
	if text == "" {
		text = "I go yesterday"
	}
	tokens := tokenize(text)
	result := WordTranscript{Text: text, Duration: 2, Words: make([]TimedWord, 0, len(tokens))}
	for index, token := range tokens {
		word := TimedWord{Text: token.text, Start: float64(index) * 0.45, End: float64(index)*0.45 + 0.25}
		if os.Getenv("BUDDY_E2E_WORDS_MISSING_BOUNDARIES") != "1" {
			word.AvgLogProb, word.NoSpeech = &avgLogProb, &noSpeech
		}
		result.Words = append(result.Words, word)
	}
	return result, nil
}

func (ai *e2eFakeAI) Reply(_ context.Context, history []DialogueMessage, transcript, level, partnerID string) (string, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	ai.replyCalls++
	if ai.retryFirst && ai.replyCalls == 1 {
		return "", context.DeadlineExceeded
	}
	if ai.retryReply && ai.replyCalls == 2 {
		return "", context.DeadlineExceeded
	}
	if ai.retryTest {
		switch ai.attempt {
		case 2:
			ai.failedHistory = slices.Clone(history)
			return "", context.DeadlineExceeded
		case 3:
			if !slices.Equal(ai.failedHistory, history) {
				return "", errors.New("history changed on retry")
			}
		}
	}
	ai.lastHistory = append([]DialogueMessage(nil), history...)
	if transcript == "Let's practise ordering coffee" {
		if partnerID == "barista" {
			return "Of course! What would you like to order?", nil
		}
		if partnerID == "teacher" {
			return "We can practise saying, ‘I'd like a coffee, please.’ What would you like to order?", nil
		}
	}
	if strings.Contains(strings.ToLower(transcript), "instrument") {
		for _, message := range history {
			if strings.Contains(strings.ToLower(message.Text), "guitar") {
				return "You mentioned a guitar.", nil
			}
		}
	}
	if level == "advanced" {
		return "That's a fascinating way to develop your English fluency.", nil
	}
	if len(history) == 2 &&
		history[0].Role == "user" && history[0].Text == "I like to practice English" &&
		history[1].Role == "buddy" && history[1].Text == "That sounds great!" {
		return "I remember your English practice.", nil
	}
	return "That sounds great!", nil
}

func (ai *e2eFakeAI) ReplyWithMemory(ctx context.Context, history []DialogueMessage, transcript, level, partnerID string, facts []MemoryFact) (string, error) {
	if strings.Contains(strings.ToLower(transcript), "topic") {
		for _, fact := range facts {
			value := strings.ToLower(fact.Value)
			if strings.Contains(value, "hiking") {
				return "Let's talk about hiking.", nil
			}
			if strings.Contains(value, "cycling") {
				return "Let's talk about cycling.", nil
			}
		}
	}
	return ai.Reply(ctx, history, transcript, level, partnerID)
}

func (ai *e2eFakeAI) Review(_ context.Context, turns []ReviewTurn) (ConversationReview, error) {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	ai.reviewCalls++
	if ai.reviewCalls <= ai.reviewFails {
		return ConversationReview{}, context.DeadlineExceeded
	}
	for _, turn := range turns {
		if turn.Role == "user" && turn.Text == "I enjoy hiking every weekend. Last month I walked a long trail with friends. We packed sandwiches and water because the path was steep. It was tiring, but I want to do it again tomorrow." {
			return ConversationReview{
				PositiveExample: ReviewExample{SourceMessageID: turn.ID, Quote: "I enjoy hiking every weekend", Explanation: "The phrase clearly shares a personal interest."},
				Corrections:     []ReviewCorrection{},
				Assessment: ReviewAssessment{
					Grammar:          e2eScoredCriterion(4, turn.ID, "I enjoy hiking every weekend", "We packed sandwiches and water"),
					TenseConsistency: e2eScoredCriterion(4, turn.ID, "Last month I walked a long trail with friends", "I want to do it again tomorrow"),
					Vocabulary:       e2eScoredCriterion(4, turn.ID, "a long trail", "steep"),
					Coherence:        e2eScoredCriterion(4, turn.ID, "I enjoy hiking every weekend. Last month I walked a long trail with friends.", "We packed sandwiches and water because the path was steep. It was tiring, but I want to do it again tomorrow."),
				},
			}, nil
		}
		if turn.Role == "user" && turn.Text == "I enjoy hiking and swimming." {
			return ConversationReview{
				PositiveExample: ReviewExample{SourceMessageID: turn.ID, Quote: turn.Text, Explanation: "The phrase clearly shares a personal interest."},
				Corrections:     []ReviewCorrection{},
				Assessment: ReviewAssessment{
					Grammar:          insufficientAssessment(),
					TenseConsistency: insufficientAssessment(),
					Vocabulary:       e2eScoredCriterion(4, turn.ID, "hiking", "swimming"),
					Coherence:        insufficientAssessment(),
				},
			}, nil
		}
		if turn.Role == "user" && turn.Text == "I like, like hiking" {
			return ConversationReview{
				PositiveExample: ReviewExample{SourceMessageID: turn.ID, Quote: "I like", Explanation: "The phrase communicates a clear preference."},
				Corrections:     []ReviewCorrection{{SourceMessageID: turn.ID, Quote: "I like, like hiking", Correction: "I like hiking", Explanation: "Remove the repeated word.", Category: "grammar"}},
			}, nil
		}
		if turn.Role == "user" && turn.Text == "I go yesterday" {
			return ConversationReview{
				PositiveExample: ReviewExample{SourceMessageID: turn.ID, Quote: turn.Text, Explanation: "The meaning is easy to understand."},
				Corrections: []ReviewCorrection{
					{SourceMessageID: turn.ID, Quote: "I go yesterday", Correction: "I went yesterday", Explanation: "Use the past form with yesterday.", Category: "tense_consistency"},
					{SourceMessageID: turn.ID, Quote: "I live near the sea", Correction: "I live inland", Explanation: "Unsupported fixture quote.", Category: "grammar"},
				},
			}, nil
		}
	}
	for _, turn := range turns {
		if turn.Role == "user" {
			return ConversationReview{
				PositiveExample: ReviewExample{SourceMessageID: turn.ID, Quote: turn.Text, Explanation: "The meaning is easy to understand."},
				Corrections:     []ReviewCorrection{},
			}, nil
		}
	}
	return ConversationReview{}, errInvalidReview
}

func (ai *e2eFakeAI) turnHistory() string {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	data, _ := json.Marshal(ai.lastHistory)
	return string(data)
}

func e2eScoredCriterion(score int, messageID string, quotes ...string) CriterionAssessment {
	evidence := make([]AssessmentEvidence, 0, len(quotes))
	for _, quote := range quotes {
		evidence = append(evidence, AssessmentEvidence{SourceMessageID: messageID, Quote: quote})
	}
	return CriterionAssessment{Score: &score, Evidence: evidence, Explanation: "The examples support this criterion."}
}

func e2eAI() TurnAI {
	if os.Getenv("BUDDY_E2E_NO_AI") == "1" {
		return nil
	}
	return &e2eFakeAI{
		retryTest:  os.Getenv("BUDDY_E2E_RETRY_SECOND") == "1",
		retryReply: os.Getenv("BUDDY_E2E_REPLY_FAILURE") == "1",
		retryFirst: os.Getenv("BUDDY_E2E_REPLY_FAILURE_FIRST") == "1",
		reviewFails: func() int {
			if os.Getenv("BUDDY_E2E_REVIEW_FAILURE_FIRST") == "1" {
				return 1
			}
			return 0
		}(),
		empty: os.Getenv("BUDDY_E2E_EMPTY_TRANSCRIPT") == "1",
	}
}
