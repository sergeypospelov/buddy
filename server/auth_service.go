package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type authSessionContextKey struct{}

type AuthService struct {
	Config AuthConfig
	Store  AccountStore
	OIDC   OIDCClient
	Now    func() time.Time
}

func NewAuthService(config AuthConfig, store AccountStore, oidcClient OIDCClient) *AuthService {
	return &AuthService{Config: config, Store: store, OIDC: oidcClient, Now: time.Now}
}

func (s *AuthService) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC()
	}
	return time.Now().UTC()
}

func newAccountID() (string, error) {
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return "", err
	}
	id[6] = (id[6] & 0x0f) | 0x40
	id[8] = (id[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x", id[0:4], id[4:6], id[6:8], id[8:10], id[10:16]), nil
}

func randomOpaqueToken() (string, error) {
	var value [32]byte
	if _, err := rand.Read(value[:]); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(value[:]), nil
}

func hashOpaqueToken(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

func constantTimeEqual(left, right string) bool {
	if len(left) != len(right) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(left), []byte(right)) == 1
}

func pkceChallenge(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func validPKCEValue(value string, min, max int) bool {
	if len(value) < min || len(value) > max {
		return false
	}
	decoded, err := base64.RawURLEncoding.DecodeString(value)
	return err == nil && len(decoded) >= 32
}

func (s *AuthService) Register(mux *http.ServeMux) {
	mux.Handle("GET /v1/auth/login", http.HandlerFunc(s.beginWebLogin))
	mux.Handle("GET /v1/auth/callback", http.HandlerFunc(s.finishWebLogin))
	mux.Handle("GET /v1/auth/electron/start", http.HandlerFunc(s.beginElectronLogin))
	mux.Handle("POST /v1/auth/electron/callback", http.HandlerFunc(s.finishElectronLogin))
	mux.Handle("GET /v1/account", authenticatedPrincipalHandler(s, http.HandlerFunc(s.getAccount)))
	mux.Handle("PUT /v1/account/settings", authenticatedPrincipalHandler(s, s.requireCSRF(http.HandlerFunc(s.updateSettings))))
	mux.Handle("POST /v1/auth/logout", authenticatedPrincipalHandler(s, s.requireCSRF(http.HandlerFunc(s.logout))))
}

func registerDisabledAuth(mux *http.ServeMux) {
	for _, route := range []string{
		"GET /v1/auth/login",
		"GET /v1/auth/callback",
		"GET /v1/auth/electron/start",
		"POST /v1/auth/electron/callback",
		"GET /v1/account",
		"PUT /v1/account/settings",
		"POST /v1/auth/logout",
	} {
		mux.Handle(route, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			http.Error(w, "account authentication is not configured", http.StatusServiceUnavailable)
		}))
	}
}

func (s *AuthService) beginWebLogin(w http.ResponseWriter, r *http.Request) {
	state, err := randomOpaqueToken()
	if err != nil {
		authUnavailable(w)
		return
	}
	nonce, err := randomOpaqueToken()
	if err != nil {
		authUnavailable(w)
		return
	}
	verifier, err := randomOpaqueToken()
	if err != nil {
		authUnavailable(w)
		return
	}
	challenge := pkceChallenge(verifier)
	now := s.now()
	transaction := AuthTransaction{
		StateHash:     hashOpaqueToken(state),
		Flow:          "web",
		Nonce:         nonce,
		CodeVerifier:  verifier,
		CodeChallenge: challenge,
		RedirectURI:   s.Config.WebRedirectURL,
		CreatedAt:     now,
		ExpiresAt:     now.Add(5 * time.Minute),
	}
	if err := s.Store.SaveAuthTransaction(r.Context(), transaction); err != nil {
		authUnavailable(w)
		return
	}
	authURL, err := s.OIDC.AuthorizationURL(s.Config.WebClientID, transaction.RedirectURI, state, nonce, challenge)
	if err != nil {
		authUnavailable(w)
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name: "buddy_oidc_state", Value: state, Path: "/v1/auth/callback", Expires: transaction.ExpiresAt,
		MaxAge: 300, HttpOnly: true, Secure: s.Config.CookieSecure, SameSite: http.SameSiteLaxMode,
	})
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, authURL, http.StatusFound)
}

func (s *AuthService) finishWebLogin(w http.ResponseWriter, r *http.Request) {
	state := r.URL.Query().Get("state")
	stateCookie, err := r.Cookie("buddy_oidc_state")
	if err != nil || state == "" || !constantTimeEqual(stateCookie.Value, state) {
		clearStateCookie(w, s.Config.CookieSecure)
		authDenied(w)
		return
	}
	transaction, err := s.Store.ConsumeAuthTransaction(r.Context(), hashOpaqueToken(state))
	clearStateCookie(w, s.Config.CookieSecure)
	if err != nil || transaction.Flow != "web" || transaction.ExpiresAt.Before(s.now()) || transaction.RedirectURI != s.Config.WebRedirectURL {
		authDenied(w)
		return
	}
	if r.URL.Query().Get("error") != "" {
		authDenied(w)
		return
	}
	identity, err := s.completeOIDC(r.Context(), s.Config.WebClientID, s.Config.WebClientSecret,
		r.URL.Query().Get("code"), transaction.RedirectURI, transaction.CodeVerifier, transaction.Nonce)
	if err != nil {
		authDenied(w)
		return
	}
	account, err := s.Store.FindOrCreateAccount(r.Context(), identity.Issuer, identity.Subject, identity.Email, identity.DisplayName)
	if err != nil {
		authUnavailable(w)
		return
	}
	if err := s.issueSession(w, r.Context(), account.ID); err != nil {
		authUnavailable(w)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, "/", http.StatusSeeOther)
}

func (s *AuthService) beginElectronLogin(w http.ResponseWriter, r *http.Request) {
	state := r.URL.Query().Get("state")
	challenge := r.URL.Query().Get("code_challenge")
	redirectURI := r.URL.Query().Get("redirect_uri")
	if !validPKCEValue(state, 43, 128) || !validPKCEValue(challenge, 43, 128) || !validLoopbackRedirect(redirectURI) {
		authDenied(w)
		return
	}
	nonce, err := randomOpaqueToken()
	if err != nil {
		authUnavailable(w)
		return
	}
	now := s.now()
	transaction := AuthTransaction{
		StateHash: hashOpaqueToken(state), Flow: "electron", Nonce: nonce,
		CodeChallenge: challenge, RedirectURI: redirectURI, CreatedAt: now, ExpiresAt: now.Add(5 * time.Minute),
	}
	if err := s.Store.SaveAuthTransaction(r.Context(), transaction); err != nil {
		authUnavailable(w)
		return
	}
	authURL, err := s.OIDC.AuthorizationURL(s.Config.ElectronClientID, redirectURI, state, nonce, challenge)
	if err != nil {
		authUnavailable(w)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, authURL, http.StatusFound)
}

func (s *AuthService) finishElectronLogin(w http.ResponseWriter, r *http.Request) {
	if origin := r.Header.Get("Origin"); origin != "" && origin != s.Config.PublicOrigin {
		authDenied(w)
		return
	}
	var input struct {
		Code        string `json:"code"`
		State       string `json:"state"`
		Verifier    string `json:"verifier"`
		RedirectURI string `json:"redirect_uri"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || input.Code == "" || !validPKCEValue(input.State, 43, 128) || !validPKCEValue(input.Verifier, 43, 128) {
		authDenied(w)
		return
	}
	transaction, err := s.Store.ConsumeAuthTransaction(r.Context(), hashOpaqueToken(input.State))
	if err != nil || transaction.Flow != "electron" || transaction.ExpiresAt.Before(s.now()) || input.RedirectURI != transaction.RedirectURI || !validLoopbackRedirect(input.RedirectURI) || !constantTimeEqual(pkceChallenge(input.Verifier), transaction.CodeChallenge) {
		authDenied(w)
		return
	}
	identity, err := s.completeOIDC(r.Context(), s.Config.ElectronClientID, "", input.Code, transaction.RedirectURI, input.Verifier, transaction.Nonce)
	if err != nil {
		authDenied(w)
		return
	}
	account, err := s.Store.FindOrCreateAccount(r.Context(), identity.Issuer, identity.Subject, identity.Email, identity.DisplayName)
	if err != nil {
		authUnavailable(w)
		return
	}
	if err := s.issueSession(w, r.Context(), account.ID); err != nil {
		authUnavailable(w)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNoContent)
}

func (s *AuthService) completeOIDC(ctx context.Context, clientID, clientSecret, code, redirectURI, verifier, nonce string) (VerifiedIdentity, error) {
	if code == "" || verifier == "" || nonce == "" || s.OIDC == nil {
		return VerifiedIdentity{}, errors.New("incomplete OpenID Connect response")
	}
	rawIDToken, err := s.OIDC.ExchangeCode(ctx, clientID, clientSecret, code, redirectURI, verifier)
	if err != nil {
		return VerifiedIdentity{}, err
	}
	identity, err := s.OIDC.VerifyIDToken(ctx, rawIDToken, clientID, nonce)
	if err != nil || identity.Issuer != s.Config.Issuer || identity.Subject == "" {
		return VerifiedIdentity{}, errors.New("OpenID Connect identity does not match configured issuer")
	}
	return identity, nil
}

func (s *AuthService) issueSession(w http.ResponseWriter, ctx context.Context, accountID string) error {
	value, err := randomOpaqueToken()
	if err != nil {
		return err
	}
	csrf, err := randomOpaqueToken()
	if err != nil {
		return err
	}
	now := s.now()
	session := BuddySession{
		SessionHash: hashOpaqueToken(value), CSRFHash: hashOpaqueToken(csrf), AccountID: accountID,
		CreatedAt: now, ExpiresAt: now.Add(s.Config.SessionTTL),
	}
	if err := s.Store.CreateSession(ctx, session); err != nil {
		return err
	}
	maxAge := int(s.Config.SessionTTL.Seconds())
	http.SetCookie(w, &http.Cookie{
		Name: s.Config.SessionCookie, Value: value, Path: "/", Expires: session.ExpiresAt,
		MaxAge: maxAge, HttpOnly: true, Secure: s.Config.CookieSecure, SameSite: http.SameSiteLaxMode,
	})
	http.SetCookie(w, &http.Cookie{
		Name: s.Config.CSRFCookie, Value: csrf, Path: "/", Expires: session.ExpiresAt,
		MaxAge: maxAge, HttpOnly: false, Secure: s.Config.CookieSecure, SameSite: http.SameSiteStrictMode,
	})
	w.Header().Set("Cache-Control", "no-store")
	return nil
}

func (s *AuthService) AuthenticatePrincipal(r *http.Request) (Principal, error) {
	session, err := s.sessionFromRequest(r)
	if err != nil {
		return Principal{}, err
	}
	return Principal{AccountID: session.AccountID}, nil
}

func (s *AuthService) sessionFromRequest(r *http.Request) (BuddySession, error) {
	cookie, err := r.Cookie(s.Config.SessionCookie)
	if err != nil || cookie.Value == "" {
		return BuddySession{}, errInvalidSession
	}
	session, err := s.Store.LookupSession(r.Context(), hashOpaqueToken(cookie.Value), s.now())
	if err != nil || !validPrincipal(Principal{AccountID: session.AccountID}) {
		return BuddySession{}, errInvalidSession
	}
	return session, nil
}

func (s *AuthService) requireCSRF(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isSameOrigin(r, s.Config.PublicOrigin) {
			authDenied(w)
			return
		}
		session, err := s.sessionFromRequest(r)
		csrfCookie, cookieErr := r.Cookie(s.Config.CSRFCookie)
		header := r.Header.Get("X-Buddy-CSRF")
		if err != nil || cookieErr != nil || header == "" || !constantTimeEqual(header, csrfCookie.Value) || !constantTimeEqual(hashOpaqueToken(header), session.CSRFHash) {
			authDenied(w)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func isSameOrigin(r *http.Request, expected string) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return false
	}
	parsed, err := url.Parse(origin)
	if err != nil || parsed.User != nil || parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return false
	}
	return constantTimeEqual(originOf(parsed), originOfMustParse(expected))
}

func originOfMustParse(value string) string {
	parsed, err := url.Parse(value)
	if err != nil {
		return ""
	}
	return originOf(parsed)
}

func (s *AuthService) getAccount(w http.ResponseWriter, r *http.Request) {
	principal, ok := verifiedPrincipalFromRequest(r)
	if !ok {
		authDenied(w)
		return
	}
	account, err := s.Store.GetAccount(r.Context(), principal.AccountID)
	if err != nil {
		authDenied(w)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	if json.NewEncoder(w).Encode(account) != nil {
		return
	}
}

func (s *AuthService) updateSettings(w http.ResponseWriter, r *http.Request) {
	principal, ok := verifiedPrincipalFromRequest(r)
	if !ok {
		authDenied(w)
		return
	}
	var input struct {
		ResponseDifficulty  string `json:"response_difficulty"`
		ConversationPartner string `json:"conversation_partner"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, 8<<10)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || input.ResponseDifficulty != "simple" && input.ResponseDifficulty != "advanced" {
		authDenied(w)
		return
	}
	if _, ok := findConversationPartner(input.ConversationPartner); !ok {
		authDenied(w)
		return
	}
	account, err := s.Store.UpdateAccountSettings(r.Context(), principal.AccountID, input.ResponseDifficulty, input.ConversationPartner, s.now())
	if err != nil {
		authDenied(w)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(account)
}

func (s *AuthService) logout(w http.ResponseWriter, r *http.Request) {
	session, err := s.sessionFromRequest(r)
	if err != nil || s.Store.RevokeSession(r.Context(), session.SessionHash, s.now()) != nil {
		authDenied(w)
		return
	}
	clearSessionCookie(w, s.Config.SessionCookie, s.Config.CookieSecure, true)
	clearSessionCookie(w, s.Config.CSRFCookie, s.Config.CookieSecure, false)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNoContent)
}

func clearSessionCookie(w http.ResponseWriter, name string, secure, httpOnly bool) {
	http.SetCookie(w, &http.Cookie{Name: name, Value: "", Path: "/", MaxAge: -1, Expires: time.Unix(1, 0), Secure: secure, HttpOnly: httpOnly, SameSite: http.SameSiteLaxMode})
}

func clearStateCookie(w http.ResponseWriter, secure bool) {
	http.SetCookie(w, &http.Cookie{Name: "buddy_oidc_state", Value: "", Path: "/v1/auth/callback", MaxAge: -1, Expires: time.Unix(1, 0), Secure: secure, HttpOnly: true, SameSite: http.SameSiteLaxMode})
}

func validLoopbackRedirect(value string) bool {
	parsed, err := url.Parse(value)
	if err != nil || parsed == nil || parsed.Scheme != "http" || parsed.User != nil || parsed.Path != "/callback" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return false
	}
	host := parsed.Hostname()
	if !strings.EqualFold(host, "localhost") && net.ParseIP(host) == nil {
		return false
	}
	if ip := net.ParseIP(host); ip != nil && !ip.IsLoopback() {
		return false
	}
	port, err := strconv.Atoi(parsed.Port())
	return err == nil && port > 0 && port <= 65535
}

func authDenied(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	http.Error(w, "unauthorized", http.StatusUnauthorized)
}

func authUnavailable(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	http.Error(w, "account service unavailable", http.StatusServiceUnavailable)
}
