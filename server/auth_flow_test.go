package main

import (
	"bytes"
	"context"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"golang.org/x/oauth2"
)

type authTestRig struct {
	provider *fakeOIDCProvider
	store    *fakeAccountStore
	service  *AuthService
	handler  http.Handler
}

func newAuthTestRig(t *testing.T) *authTestRig {
	t.Helper()
	provider := newFakeOIDCProvider(t)
	store := newFakeAccountStore()
	config := AuthConfig{
		Issuer: provider.issuer, WebClientID: "web-client", WebClientSecret: "web-secret",
		ElectronClientID: "desktop-client", WebRedirectURL: "https://buddy.example/v1/auth/callback",
		PublicOrigin: "https://buddy.example", SessionCookie: defaultSessionCookie,
		CSRFCookie: defaultCSRFCookie, SessionTTL: time.Hour, CookieSecure: true, Enabled: true,
	}
	service := NewAuthService(config, store, provider.oidcClient(t))
	mux := http.NewServeMux()
	service.Register(mux)
	return &authTestRig{provider: provider, store: store, service: service, handler: mux}
}

func providerRequest(provider *fakeOIDCProvider, method, target string, body io.Reader) *http.Request {
	request := httptest.NewRequest(method, target, body)
	return request.WithContext(context.WithValue(request.Context(), oauth2.HTTPClient, provider.server.Client()))
}

type authTestCookies struct {
	session *http.Cookie
	csrf    *http.Cookie
}

func cookiesFrom(t *testing.T, response *http.Response) authTestCookies {
	t.Helper()
	var cookies authTestCookies
	for _, cookie := range response.Cookies() {
		if cookie.Name == defaultSessionCookie && cookie.MaxAge >= 0 {
			copy := *cookie
			cookies.session = &copy
		}
		if cookie.Name == defaultCSRFCookie && cookie.MaxAge >= 0 {
			copy := *cookie
			cookies.csrf = &copy
		}
	}
	if cookies.session == nil || cookies.csrf == nil {
		t.Fatalf("session cookies missing: %v", response.Cookies())
	}
	return cookies
}

func (c authTestCookies) cookieHeader() string {
	return c.session.Name + "=" + c.session.Value + "; " + c.csrf.Name + "=" + c.csrf.Value
}

func beginWebLogin(t *testing.T, rig *authTestRig, code string, claims testOIDCClaims, signingKey ...*rsa.PrivateKey) authTestCookies {
	t.Helper()
	begin := httptest.NewRecorder()
	rig.handler.ServeHTTP(begin, providerRequest(rig.provider, http.MethodGet, "/v1/auth/login", nil))
	if begin.Code != http.StatusFound {
		t.Fatalf("web login start status=%d body=%s", begin.Code, begin.Body.String())
	}
	location, err := url.Parse(begin.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	query := location.Query()
	if query.Get("state") == "" || query.Get("nonce") == "" || query.Get("code_challenge_method") != "S256" {
		t.Fatalf("web login lacks state, nonce, or S256 PKCE: %s", location)
	}
	var key *rsa.PrivateKey
	if len(signingKey) > 0 {
		key = signingKey[0]
	}
	rig.provider.addCode(t, code, "web-client", rig.service.Config.WebRedirectURL, query.Get("code_challenge"), query.Get("nonce"), claims, key)
	var stateCookie *http.Cookie
	for _, cookie := range begin.Result().Cookies() {
		if cookie.Name == "buddy_oidc_state" && cookie.Value != "" {
			copy := *cookie
			stateCookie = &copy
		}
	}
	if stateCookie == nil || !stateCookie.HttpOnly || !stateCookie.Secure || stateCookie.SameSite != http.SameSiteLaxMode {
		t.Fatalf("OIDC state cookie missing or unsafe: %+v", stateCookie)
	}
	callback := httptest.NewRecorder()
	request := providerRequest(rig.provider, http.MethodGet, "/v1/auth/callback?state="+url.QueryEscape(query.Get("state"))+"&code="+url.QueryEscape(code), nil)
	request.AddCookie(stateCookie)
	rig.handler.ServeHTTP(callback, request)
	if callback.Code != http.StatusSeeOther {
		t.Fatalf("web login callback status=%d body=%s", callback.Code, callback.Body.String())
	}
	if strings.Contains(callback.Body.String(), "provider-access-sentinel") || strings.Contains(callback.Header().Get("Set-Cookie"), "provider-access-sentinel") {
		t.Fatal("provider token leaked in callback response")
	}
	return cookiesFrom(t, callback.Result())
}

func TestWebSignInUsesVerifiedIssuerSubjectAndUpdatesMutableProfile(t *testing.T) {
	rig := newAuthTestRig(t)
	first := beginWebLogin(t, rig, "first-code", testOIDCClaims{Subject: "stable-subject", Email: "old@example.test", Name: "Buddy User"})
	second := beginWebLogin(t, rig, "second-code", testOIDCClaims{Subject: "stable-subject", Email: "new@example.test", Name: "Updated Name"})
	if count := rig.store.accountCount(); count != 1 {
		t.Fatalf("same (iss, sub) with changed email created %d accounts", count)
	}
	if first.session.Value == second.session.Value {
		t.Fatal("separate sign-ins must receive independent Buddy sessions")
	}
	response := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/v1/account?user_id=some-other-account", nil)
	request.Header.Set("Cookie", second.cookieHeader())
	rig.handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("account lookup status=%d body=%s", response.Code, response.Body.String())
	}
	var account Account
	if err := json.Unmarshal(response.Body.Bytes(), &account); err != nil {
		t.Fatal(err)
	}
	if account.Email != "new@example.test" || account.DisplayName != "Updated Name" {
		t.Fatalf("mutable profile was not refreshed by verified identity: %+v", account)
	}
	if account.ID != rig.store.sortedAccountIDs()[0] {
		t.Fatal("account route accepted a request-supplied owner identifier")
	}
}

func TestProfileSettingsSyncAcrossSessionsAndRemainOwnerScoped(t *testing.T) {
	rig := newAuthTestRig(t)
	first := beginWebLogin(t, rig, "same-account-one", testOIDCClaims{Subject: "shared", Email: "person@example.test"})
	second := beginWebLogin(t, rig, "same-account-two", testOIDCClaims{Subject: "shared", Email: "person@example.test"})
	update := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPut, "/v1/account/settings", strings.NewReader(`{"response_difficulty":"advanced","conversation_partner":"barista"}`))
	request.Header.Set("Cookie", first.cookieHeader())
	request.Header.Set("Origin", rig.service.Config.PublicOrigin)
	request.Header.Set("X-Buddy-CSRF", first.csrf.Value)
	rig.handler.ServeHTTP(update, request)
	if update.Code != http.StatusOK {
		t.Fatalf("settings update status=%d body=%s", update.Code, update.Body.String())
	}

	read := httptest.NewRecorder()
	readRequest := httptest.NewRequest(http.MethodGet, "/v1/account", nil)
	readRequest.Header.Set("Cookie", second.cookieHeader())
	rig.handler.ServeHTTP(read, readRequest)
	var account Account
	if err := json.Unmarshal(read.Body.Bytes(), &account); err != nil {
		t.Fatal(err)
	}
	if account.ResponseDifficulty != "advanced" || account.ConversationPartner != "barista" {
		t.Fatalf("portable settings did not restore to the second session: %+v", account)
	}

	for _, invalid := range []struct {
		name   string
		origin string
		csrf   string
	}{
		{name: "missing origin", csrf: first.csrf.Value},
		{name: "cross origin", origin: "https://attacker.example", csrf: first.csrf.Value},
		{name: "missing csrf", origin: rig.service.Config.PublicOrigin},
		{name: "csrf mismatch", origin: rig.service.Config.PublicOrigin, csrf: strings.Repeat("x", 43)},
	} {
		t.Run(invalid.name, func(t *testing.T) {
			response := httptest.NewRecorder()
			request := httptest.NewRequest(http.MethodPut, "/v1/account/settings", strings.NewReader(`{"response_difficulty":"simple","conversation_partner":"teacher"}`))
			request.Header.Set("Cookie", first.cookieHeader())
			if invalid.origin != "" {
				request.Header.Set("Origin", invalid.origin)
			}
			if invalid.csrf != "" {
				request.Header.Set("X-Buddy-CSRF", invalid.csrf)
			}
			rig.handler.ServeHTTP(response, request)
			if response.Code != http.StatusUnauthorized {
				t.Fatalf("invalid CSRF request status=%d", response.Code)
			}
		})
	}
}

func TestLogoutRevokesSessionAndReplayCannotReadAccount(t *testing.T) {
	rig := newAuthTestRig(t)
	cookies := beginWebLogin(t, rig, "logout-code", testOIDCClaims{Subject: "logout-subject"})
	logout := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/v1/auth/logout", nil)
	request.Header.Set("Cookie", cookies.cookieHeader())
	request.Header.Set("Origin", rig.service.Config.PublicOrigin)
	request.Header.Set("X-Buddy-CSRF", cookies.csrf.Value)
	rig.handler.ServeHTTP(logout, request)
	if logout.Code != http.StatusNoContent {
		t.Fatalf("logout status=%d body=%s", logout.Code, logout.Body.String())
	}
	for _, cookie := range logout.Result().Cookies() {
		if cookie.Name == defaultSessionCookie && cookie.MaxAge >= 0 {
			t.Fatal("logout did not clear the session cookie")
		}
	}
	for _, target := range []struct{ method, path string }{
		{http.MethodGet, "/v1/account"},
		{http.MethodPut, "/v1/account/settings?user_id=another"},
		{http.MethodPost, "/v1/auth/logout"},
	} {
		response := httptest.NewRecorder()
		replay := httptest.NewRequest(target.method, target.path, nil)
		replay.Header.Set("Cookie", cookies.cookieHeader())
		replay.Header.Set("Origin", rig.service.Config.PublicOrigin)
		replay.Header.Set("X-Buddy-CSRF", cookies.csrf.Value)
		rig.handler.ServeHTTP(response, replay)
		if response.Code != http.StatusUnauthorized {
			t.Fatalf("revoked session replay to %s returned %d", target.path, response.Code)
		}
	}
}

func TestDifferentOIDCSubjectsReceiveIsolatedAccounts(t *testing.T) {
	rig := newAuthTestRig(t)
	accountA := beginWebLogin(t, rig, "account-a", testOIDCClaims{Subject: "subject-a", Email: "same@example.test"})
	accountB := beginWebLogin(t, rig, "account-b", testOIDCClaims{Subject: "subject-b", Email: "same@example.test"})
	if rig.store.accountCount() != 2 {
		t.Fatalf("different subjects sharing one email did not get separate accounts: %d", rig.store.accountCount())
	}
	readAccount := func(cookies authTestCookies) Account {
		t.Helper()
		response := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodGet, "/v1/account?user_id="+url.QueryEscape(rig.store.sortedAccountIDs()[0]), nil)
		request.Header.Set("Cookie", cookies.cookieHeader())
		rig.handler.ServeHTTP(response, request)
		if response.Code != http.StatusOK {
			t.Fatalf("account lookup status=%d body=%s", response.Code, response.Body.String())
		}
		var result Account
		if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	viewA, viewB := readAccount(accountA), readAccount(accountB)
	if viewA.ID == viewB.ID || viewA.Email != viewB.Email {
		t.Fatalf("accounts were merged by email or owner query: A=%+v B=%+v", viewA, viewB)
	}
	body := `{"response_difficulty":"advanced","conversation_partner":"teacher","account_id":"` + viewA.ID + `"}`
	response := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPut, "/v1/account/settings", strings.NewReader(body))
	request.Header.Set("Cookie", accountB.cookieHeader())
	request.Header.Set("Origin", rig.service.Config.PublicOrigin)
	request.Header.Set("X-Buddy-CSRF", accountB.csrf.Value)
	rig.handler.ServeHTTP(response, request)
	if response.Code != http.StatusUnauthorized {
		t.Fatalf("owner substitution in settings body returned %d", response.Code)
	}
}

func TestSessionStoreFailureFailsClosedAndNoAccountResourceIsPublic(t *testing.T) {
	rig := newAuthTestRig(t)
	cookies := beginWebLogin(t, rig, "store-failure", testOIDCClaims{Subject: "failure"})
	rig.store.mu.Lock()
	rig.store.failLookups = true
	rig.store.mu.Unlock()
	for _, target := range []struct{ method, path string }{
		{http.MethodGet, "/v1/account"},
		{http.MethodPut, "/v1/account/settings"},
	} {
		response := httptest.NewRecorder()
		request := httptest.NewRequest(target.method, target.path, nil)
		request.Header.Set("Cookie", cookies.cookieHeader())
		rig.handler.ServeHTTP(response, request)
		if response.Code != http.StatusUnauthorized {
			t.Fatalf("storage failure to %s was not closed: %d", target.path, response.Code)
		}
	}
}

func TestAccountRoutesRejectMissingBuddySession(t *testing.T) {
	rig := newAuthTestRig(t)
	for _, target := range []struct{ method, path string }{
		{http.MethodGet, "/v1/account?user_id=attacker-selected"},
		{http.MethodPut, "/v1/account/settings"},
	} {
		response := httptest.NewRecorder()
		request := httptest.NewRequest(target.method, target.path, strings.NewReader(`{"response_difficulty":"advanced","conversation_partner":"barista"}`))
		request.Header.Set("Origin", rig.service.Config.PublicOrigin)
		request.Header.Set("X-Buddy-CSRF", strings.Repeat("a", 43))
		rig.handler.ServeHTTP(response, request)
		if response.Code != http.StatusUnauthorized {
			t.Fatalf("account route accepted a missing Buddy session: path=%s status=%d", target.path, response.Code)
		}
	}
}

func TestWebStateCookiePreventsStateBurnAndCallbackReplayFails(t *testing.T) {
	rig := newAuthTestRig(t)
	begin := httptest.NewRecorder()
	rig.handler.ServeHTTP(begin, providerRequest(rig.provider, http.MethodGet, "/v1/auth/login", nil))
	location, _ := url.Parse(begin.Header().Get("Location"))
	state := location.Query().Get("state")
	stateCookie := begin.Result().Cookies()[0]
	wrong := httptest.NewRecorder()
	wrongRequest := providerRequest(rig.provider, http.MethodGet, "/v1/auth/callback?state="+strings.Repeat("x", 43)+"&code=unused", nil)
	wrongRequest.AddCookie(stateCookie)
	rig.handler.ServeHTTP(wrong, wrongRequest)
	if wrong.Code != http.StatusUnauthorized {
		t.Fatalf("mismatched state returned %d", wrong.Code)
	}

	nonce := location.Query().Get("nonce")
	code := "one-time-state"
	rig.provider.addCode(t, code, "web-client", rig.service.Config.WebRedirectURL, location.Query().Get("code_challenge"), nonce, testOIDCClaims{}, nil)
	valid := httptest.NewRecorder()
	validRequest := providerRequest(rig.provider, http.MethodGet, "/v1/auth/callback?state="+url.QueryEscape(state)+"&code="+code, nil)
	validRequest.AddCookie(stateCookie)
	rig.handler.ServeHTTP(valid, validRequest)
	if valid.Code != http.StatusSeeOther {
		t.Fatalf("valid callback after failed mismatch returned %d", valid.Code)
	}
	replay := httptest.NewRecorder()
	replayRequest := providerRequest(rig.provider, http.MethodGet, "/v1/auth/callback?state="+url.QueryEscape(state)+"&code="+code, nil)
	replayRequest.AddCookie(stateCookie)
	rig.handler.ServeHTTP(replay, replayRequest)
	if replay.Code != http.StatusUnauthorized {
		t.Fatalf("replayed callback returned %d", replay.Code)
	}
}

func TestElectronAuthorizationUsesLoopbackAndBackendSessionOnly(t *testing.T) {
	rig := newAuthTestRig(t)
	state := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte("s"), 32))
	verifier := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte("v"), 32))
	challenge := pkceChallenge(verifier)
	redirect := "http://127.0.0.1:49152/callback"
	startPath := "/v1/auth/electron/start?state=" + url.QueryEscape(state) + "&code_challenge=" + url.QueryEscape(challenge) + "&redirect_uri=" + url.QueryEscape(redirect)
	start := httptest.NewRecorder()
	rig.handler.ServeHTTP(start, httptest.NewRequest(http.MethodGet, startPath, nil))
	if start.Code != http.StatusFound {
		t.Fatalf("Electron start status=%d body=%s", start.Code, start.Body.String())
	}
	authLocation, err := url.Parse(start.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	query := authLocation.Query()
	if query.Get("client_id") != "desktop-client" || query.Get("state") != state || query.Get("code_challenge") != challenge || query.Get("code_challenge_method") != "S256" || query.Get("redirect_uri") != redirect {
		t.Fatalf("desktop authorization flow is incomplete: %s", authLocation)
	}
	code := "desktop-code"
	rig.provider.addCode(t, code, "desktop-client", redirect, challenge, query.Get("nonce"), testOIDCClaims{Subject: "desktop-subject"}, nil)
	body, _ := json.Marshal(map[string]string{"code": code, "state": state, "verifier": verifier, "redirect_uri": redirect})
	mismatchedState := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte("x"), 32))
	mismatchedBody, _ := json.Marshal(map[string]string{"code": code, "state": mismatchedState, "verifier": verifier, "redirect_uri": redirect})
	mismatched := httptest.NewRecorder()
	mismatchedRequest := providerRequest(rig.provider, http.MethodPost, "/v1/auth/electron/callback", bytes.NewReader(mismatchedBody))
	mismatchedRequest.Header.Set("Content-Type", "application/json")
	rig.handler.ServeHTTP(mismatched, mismatchedRequest)
	if mismatched.Code != http.StatusUnauthorized {
		t.Fatalf("mismatched desktop state returned %d", mismatched.Code)
	}
	callback := httptest.NewRecorder()
	request := providerRequest(rig.provider, http.MethodPost, "/v1/auth/electron/callback", bytes.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	rig.handler.ServeHTTP(callback, request)
	if callback.Code != http.StatusNoContent || len(callback.Body.Bytes()) != 0 {
		t.Fatalf("Electron callback returned provider response data: status=%d body=%s", callback.Code, callback.Body.String())
	}
	cookies := cookiesFrom(t, callback.Result())
	if !cookies.session.HttpOnly || !cookies.session.Secure || cookies.session.SameSite != http.SameSiteLaxMode {
		t.Fatalf("Electron Buddy session cookie is unsafe: %+v", cookies.session)
	}
	if strings.Contains(callback.Header().Get("Set-Cookie"), "provider-access-sentinel") {
		t.Fatal("provider access token leaked through Electron handoff")
	}

	replay := httptest.NewRecorder()
	replayRequest := providerRequest(rig.provider, http.MethodPost, "/v1/auth/electron/callback", bytes.NewReader(body))
	replayRequest.Header.Set("Content-Type", "application/json")
	rig.handler.ServeHTTP(replay, replayRequest)
	if replay.Code != http.StatusUnauthorized {
		t.Fatalf("replayed desktop callback returned %d", replay.Code)
	}
}

func TestElectronRejectsRemoteRedirectAndWrongVerifier(t *testing.T) {
	rig := newAuthTestRig(t)
	state := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte("a"), 32))
	verifier := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte("b"), 32))
	challenge := pkceChallenge(verifier)
	remote := httptest.NewRecorder()
	remotePath := "/v1/auth/electron/start?state=" + state + "&code_challenge=" + challenge + "&redirect_uri=" + url.QueryEscape("https://attacker.example/callback")
	rig.handler.ServeHTTP(remote, httptest.NewRequest(http.MethodGet, remotePath, nil))
	if remote.Code != http.StatusUnauthorized {
		t.Fatalf("remote Electron callback accepted: %d", remote.Code)
	}

	redirect := "http://127.0.0.1:41231/callback"
	startPath := "/v1/auth/electron/start?state=" + state + "&code_challenge=" + challenge + "&redirect_uri=" + url.QueryEscape(redirect)
	start := httptest.NewRecorder()
	rig.handler.ServeHTTP(start, httptest.NewRequest(http.MethodGet, startPath, nil))
	query := mustURLQuery(t, start.Header().Get("Location"))
	rig.provider.addCode(t, "wrong-verifier", "desktop-client", redirect, challenge, query.Get("nonce"), testOIDCClaims{}, nil)
	body, _ := json.Marshal(map[string]string{"code": "wrong-verifier", "state": state, "verifier": strings.Repeat("z", 43), "redirect_uri": redirect})
	wrong := httptest.NewRecorder()
	wrongRequest := providerRequest(rig.provider, http.MethodPost, "/v1/auth/electron/callback", bytes.NewReader(body))
	wrongRequest.Header.Set("Content-Type", "application/json")
	rig.handler.ServeHTTP(wrong, wrongRequest)
	if wrong.Code != http.StatusUnauthorized || len(rig.store.sessions) != 0 {
		t.Fatalf("wrong verifier created a Buddy session: status=%d", wrong.Code)
	}
}

func mustURLQuery(t *testing.T, value string) url.Values {
	t.Helper()
	parsed, err := url.Parse(value)
	if err != nil {
		t.Fatal(err)
	}
	return parsed.Query()
}

func TestExpiredBuddySessionIsRejected(t *testing.T) {
	rig := newAuthTestRig(t)
	cookies := beginWebLogin(t, rig, "expiring-session", testOIDCClaims{Subject: "expire"})
	accountID := rig.store.sortedAccountIDs()[0]
	rig.store.mu.Lock()
	for hash, session := range rig.store.sessions {
		session.ExpiresAt = rig.service.now().Add(-time.Second)
		rig.store.sessions[hash] = session
	}
	rig.store.mu.Unlock()
	request := httptest.NewRequest(http.MethodGet, "/v1/account", nil)
	request.Header.Set("Cookie", cookies.cookieHeader())
	response := httptest.NewRecorder()
	rig.handler.ServeHTTP(response, request)
	if response.Code != http.StatusUnauthorized {
		t.Fatalf("expired session for %s returned %d", accountID, response.Code)
	}
}
