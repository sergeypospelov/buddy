package main

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/oauth2"
)

type testOIDCClaims struct {
	Issuer        string `json:"iss"`
	Subject       string `json:"sub"`
	Audience      any    `json:"aud"`
	ExpiresAt     int64  `json:"exp"`
	IssuedAt      int64  `json:"iat"`
	Nonce         string `json:"nonce"`
	Email         string `json:"email"`
	EmailVerified bool   `json:"email_verified"`
	Name          string `json:"name"`
}

type fakeOIDCCode struct {
	token             string
	clientID          string
	redirectURI       string
	expectedChallenge string
	used              bool
}

type fakeOIDCProvider struct {
	server     *httptest.Server
	issuer     string
	privateKey *rsa.PrivateKey
	wrongKey   *rsa.PrivateKey
	mu         sync.Mutex
	codes      map[string]fakeOIDCCode
}

type oidcVerifierCase struct {
	name       string
	claims     testOIDCClaims
	signingKey *rsa.PrivateKey
	nonce      string
}

func newFakeOIDCProvider(t *testing.T) *fakeOIDCProvider {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	wrongKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	provider := &fakeOIDCProvider{privateKey: key, wrongKey: wrongKey, codes: make(map[string]fakeOIDCCode)}
	provider.server = httptest.NewTLSServer(http.HandlerFunc(provider.serveHTTP))
	provider.issuer = provider.server.URL
	t.Cleanup(provider.server.Close)
	return provider
}

func (p *fakeOIDCProvider) context() context.Context {
	return context.WithValue(context.Background(), oauth2.HTTPClient, p.server.Client())
}

func (p *fakeOIDCProvider) oidcClient(t *testing.T) *DiscoveredOIDCClient {
	t.Helper()
	client, err := NewDiscoveredOIDCClient(p.context(), p.issuer)
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func (p *fakeOIDCProvider) serveHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/.well-known/openid-configuration":
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"issuer": p.issuer, "authorization_endpoint": p.issuer + "/authorize",
			"token_endpoint": p.issuer + "/token", "jwks_uri": p.issuer + "/keys",
			"response_types_supported": []string{"code"}, "subject_types_supported": []string{"public"},
			"id_token_signing_alg_values_supported": []string{"RS256"},
			"token_endpoint_auth_methods_supported": []string{"client_secret_post", "client_secret_basic", "none"},
		})
	case "/keys":
		modulus := base64.RawURLEncoding.EncodeToString(p.privateKey.PublicKey.N.Bytes())
		exponent := big.NewInt(int64(p.privateKey.PublicKey.E)).Bytes()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": []any{map[string]string{
			"kty": "RSA", "kid": "test-key", "use": "sig", "alg": "RS256",
			"n": modulus, "e": base64.RawURLEncoding.EncodeToString(exponent),
		}}})
	case "/token":
		p.handleToken(w, r)
	case "/authorize":
		w.WriteHeader(http.StatusNoContent)
	default:
		http.NotFound(w, r)
	}
}

func (p *fakeOIDCProvider) handleToken(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseForm(); err != nil {
		http.Error(w, "invalid form", http.StatusBadRequest)
		return
	}
	clientID := r.Form.Get("client_id")
	if clientID == "" {
		clientID, _, _ = r.BasicAuth()
	}
	code := r.Form.Get("code")
	verifier := r.Form.Get("code_verifier")
	p.mu.Lock()
	entry, exists := p.codes[code]
	if !exists || entry.used || clientID != entry.clientID || r.Form.Get("redirect_uri") != entry.redirectURI || pkceChallenge(verifier) != entry.expectedChallenge {
		p.mu.Unlock()
		http.Error(w, "invalid code exchange", http.StatusBadRequest)
		return
	}
	entry.used = true
	p.codes[code] = entry
	p.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"access_token": "provider-access-sentinel", "token_type": "Bearer", "expires_in": 3600,
		"id_token": entry.token,
	})
}

func (p *fakeOIDCProvider) makeIDToken(t *testing.T, claims testOIDCClaims, signingKey *rsa.PrivateKey) string {
	t.Helper()
	header, _ := json.Marshal(map[string]string{"alg": "RS256", "kid": "test-key", "typ": "JWT"})
	body, err := json.Marshal(claims)
	if err != nil {
		t.Fatal(err)
	}
	unsigned := base64.RawURLEncoding.EncodeToString(header) + "." + base64.RawURLEncoding.EncodeToString(body)
	digest := sha256.Sum256([]byte(unsigned))
	signature, err := rsa.SignPKCS1v15(rand.Reader, signingKey, crypto.SHA256, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	return unsigned + "." + base64.RawURLEncoding.EncodeToString(signature)
}

func (p *fakeOIDCProvider) addCode(t *testing.T, code, clientID, redirectURI, challenge, nonce string, claims testOIDCClaims, signingKey *rsa.PrivateKey) {
	t.Helper()
	if claims.Issuer == "" {
		claims.Issuer = p.issuer
	}
	if claims.Subject == "" {
		claims.Subject = "subject-1"
	}
	if claims.Audience == nil {
		claims.Audience = clientID
	}
	if claims.ExpiresAt == 0 {
		claims.ExpiresAt = time.Now().Add(5 * time.Minute).Unix()
	}
	if claims.IssuedAt == 0 {
		claims.IssuedAt = time.Now().Unix()
	}
	if claims.Nonce == "" {
		claims.Nonce = nonce
	}
	if signingKey == nil {
		signingKey = p.privateKey
	}
	entry := fakeOIDCCode{
		token: p.makeIDToken(t, claims, signingKey), clientID: clientID,
		redirectURI: redirectURI, expectedChallenge: challenge,
	}
	p.mu.Lock()
	p.codes[code] = entry
	p.mu.Unlock()
}

func TestMaintainedOIDCVerifierChecksSignatureIssuerAudienceExpiryAndNonce(t *testing.T) {
	provider := newFakeOIDCProvider(t)
	client := provider.oidcClient(t)
	now := time.Now()
	valid := func() testOIDCClaims {
		return testOIDCClaims{
			Issuer: provider.issuer, Subject: "sub-1", Audience: "web-client",
			ExpiresAt: now.Add(5 * time.Minute).Unix(), IssuedAt: now.Unix(), Nonce: "expected-nonce",
		}
	}
	tests := []oidcVerifierCase{
		{name: "invalid signature", claims: valid(), signingKey: provider.wrongKey, nonce: "expected-nonce"},
		{name: "wrong issuer", claims: func() testOIDCClaims { c := valid(); c.Issuer += "/attacker"; return c }(), nonce: "expected-nonce"},
		{name: "wrong audience", claims: func() testOIDCClaims { c := valid(); c.Audience = "other-client"; return c }(), nonce: "expected-nonce"},
		{name: "expired", claims: func() testOIDCClaims { c := valid(); c.ExpiresAt = now.Add(-time.Minute).Unix(); return c }(), nonce: "expected-nonce"},
		{name: "wrong nonce", claims: func() testOIDCClaims { c := valid(); c.Nonce = "other-nonce"; return c }(), nonce: "expected-nonce"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			token := provider.makeIDToken(t, test.claims, test.signingKeyOr(provider))
			if _, err := client.VerifyIDToken(provider.context(), token, "web-client", test.nonce); err == nil {
				t.Fatal("invalid ID token was accepted")
			}
		})
	}
	identity, err := client.VerifyIDToken(provider.context(), provider.makeIDToken(t, valid(), provider.privateKey), "web-client", "expected-nonce")
	if err != nil || identity.Issuer != provider.issuer || identity.Subject != "sub-1" {
		t.Fatalf("valid ID token was rejected: identity=%+v err=%v", identity, err)
	}
}

func (test oidcVerifierCase) signingKeyOr(provider *fakeOIDCProvider) *rsa.PrivateKey {
	if test.signingKey == nil {
		return provider.privateKey
	}
	return test.signingKey
}

func TestFakeOIDCProviderJWKSMatchesSigningKey(t *testing.T) {
	provider := newFakeOIDCProvider(t)
	response, err := provider.server.Client().Get(provider.issuer + "/keys")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	var document struct {
		Keys []map[string]string `json:"keys"`
	}
	if err := json.NewDecoder(response.Body).Decode(&document); err != nil || len(document.Keys) != 1 {
		t.Fatalf("invalid fake JWKS: keys=%v err=%v", document.Keys, err)
	}
	if got := document.Keys[0]["n"]; got != base64.RawURLEncoding.EncodeToString(provider.privateKey.PublicKey.N.Bytes()) {
		t.Fatal("fake JWKS modulus does not match signing key")
	}
}

func TestOAuthAuthorizationURLUsesCodeStateNonceAndPKCES256(t *testing.T) {
	provider := newFakeOIDCProvider(t)
	client := provider.oidcClient(t)
	redirect := "https://buddy.example/v1/auth/callback"
	state := strings.Repeat("s", 43)
	nonce := strings.Repeat("n", 43)
	challenge := strings.Repeat("c", 43)
	location, err := client.AuthorizationURL("web-client", redirect, state, nonce, challenge)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := url.Parse(location)
	if err != nil {
		t.Fatal(err)
	}
	query := parsed.Query()
	if query.Get("response_type") != "code" || query.Get("state") != state || query.Get("nonce") != nonce || query.Get("code_challenge") != challenge || query.Get("code_challenge_method") != "S256" || query.Get("redirect_uri") != redirect {
		t.Fatalf("incomplete authorization URL: %s", location)
	}
	if !strings.Contains(query.Get("scope"), "openid") {
		t.Fatalf("openid scope missing: %s", location)
	}
}

func TestFakeOIDCCodeCannotBeExchangedWithWrongPKCEVerifier(t *testing.T) {
	provider := newFakeOIDCProvider(t)
	client := provider.oidcClient(t)
	verifier := base64.RawURLEncoding.EncodeToString([]byte(strings.Repeat("v", 32)))
	challenge := pkceChallenge(verifier)
	redirect := "https://buddy.example/v1/auth/callback"
	provider.addCode(t, "test-code", "web-client", redirect, challenge, "nonce", testOIDCClaims{}, nil)
	if _, err := client.ExchangeCode(provider.context(), "web-client", "", "test-code", redirect, strings.Repeat("x", 43)); err == nil {
		t.Fatal("authorization code exchange accepted a different PKCE verifier")
	}
}

func TestFakeOIDCServerHasNoPrivateKeyInJWKS(t *testing.T) {
	provider := newFakeOIDCProvider(t)
	response, err := provider.server.Client().Get(provider.issuer + "/keys")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "private") {
		t.Fatal("JWKS must not contain private key material")
	}
}
