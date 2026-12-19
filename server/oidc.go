package main

import (
	"context"
	"errors"
	"strings"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

type VerifiedIdentity struct {
	Issuer      string
	Subject     string
	Email       string
	DisplayName string
}

type OIDCClient interface {
	AuthorizationURL(clientID, redirectURI, state, nonce, codeChallenge string) (string, error)
	ExchangeCode(context.Context, string, string, string, string, string) (string, error)
	VerifyIDToken(context.Context, string, string, string) (VerifiedIdentity, error)
}

type DiscoveredOIDCClient struct {
	provider *oidc.Provider
}

func NewDiscoveredOIDCClient(ctx context.Context, issuer string) (*DiscoveredOIDCClient, error) {
	provider, err := oidc.NewProvider(ctx, issuer)
	if err != nil {
		return nil, errors.New("discover configured OpenID Connect issuer")
	}
	return &DiscoveredOIDCClient{provider: provider}, nil
}

func (c *DiscoveredOIDCClient) oauthConfig(clientID, clientSecret, redirectURI string) *oauth2.Config {
	return &oauth2.Config{
		ClientID:     clientID,
		ClientSecret: clientSecret,
		Endpoint:     c.provider.Endpoint(),
		RedirectURL:  redirectURI,
		Scopes:       []string{oidc.ScopeOpenID, "profile", "email"},
	}
}

func (c *DiscoveredOIDCClient) AuthorizationURL(clientID, redirectURI, state, nonce, codeChallenge string) (string, error) {
	if c == nil || c.provider == nil {
		return "", errors.New("OIDC provider is unavailable")
	}
	return c.oauthConfig(clientID, "", redirectURI).AuthCodeURL(state,
		oauth2.SetAuthURLParam("nonce", nonce),
		oauth2.SetAuthURLParam("code_challenge", codeChallenge),
		oauth2.SetAuthURLParam("code_challenge_method", "S256")), nil
}

func (c *DiscoveredOIDCClient) ExchangeCode(ctx context.Context, clientID, clientSecret, code, redirectURI, verifier string) (string, error) {
	if c == nil || c.provider == nil || strings.TrimSpace(code) == "" {
		return "", errors.New("OIDC provider is unavailable")
	}
	token, err := c.oauthConfig(clientID, clientSecret, redirectURI).Exchange(ctx, code, oauth2.VerifierOption(verifier))
	if err != nil {
		return "", errors.New("exchange OpenID Connect authorization code")
	}
	rawIDToken, ok := token.Extra("id_token").(string)
	if !ok || rawIDToken == "" {
		return "", errors.New("OpenID Connect token response has no ID token")
	}
	return rawIDToken, nil
}

func (c *DiscoveredOIDCClient) VerifyIDToken(ctx context.Context, rawIDToken, clientID, expectedNonce string) (VerifiedIdentity, error) {
	if c == nil || c.provider == nil || rawIDToken == "" || clientID == "" {
		return VerifiedIdentity{}, errors.New("OpenID Connect ID token is unavailable")
	}
	idToken, err := c.provider.Verifier(&oidc.Config{ClientID: clientID}).Verify(ctx, rawIDToken)
	if err != nil {
		return VerifiedIdentity{}, errors.New("verify OpenID Connect ID token")
	}
	if expectedNonce == "" || !constantTimeEqual(idToken.Nonce, expectedNonce) || idToken.Issuer == "" || idToken.Subject == "" {
		return VerifiedIdentity{}, errors.New("OpenID Connect nonce or identity is invalid")
	}
	var claims struct {
		Email         string `json:"email"`
		Name          string `json:"name"`
		EmailVerified bool   `json:"email_verified"`
	}
	if err := idToken.Claims(&claims); err != nil {
		return VerifiedIdentity{}, errors.New("read verified OpenID Connect claims")
	}
	return VerifiedIdentity{
		Issuer:      idToken.Issuer,
		Subject:     idToken.Subject,
		Email:       claims.Email,
		DisplayName: claims.Name,
	}, nil
}
