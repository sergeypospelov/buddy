package main

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"time"
)

const (
	defaultSessionCookie = "buddy_session"
	defaultCSRFCookie    = "buddy_csrf"
	defaultSessionTTL    = 30 * 24 * time.Hour
)

type AuthConfig struct {
	Issuer           string
	WebClientID      string
	WebClientSecret  string
	ElectronClientID string
	WebRedirectURL   string
	PublicOrigin     string
	DatabaseURL      string
	SessionCookie    string
	CSRFCookie       string
	SessionTTL       time.Duration
	CookieSecure     bool
	Enabled          bool
}

func loadAuthConfigFromEnv() (AuthConfig, error) {
	return parseAuthConfig(os.Getenv)
}

func parseAuthConfig(getenv func(string) string) (AuthConfig, error) {
	if getenv == nil {
		return AuthConfig{}, errors.New("environment reader is required")
	}
	values := map[string]string{
		"OIDC_ISSUER":             strings.TrimSpace(getenv("OIDC_ISSUER")),
		"OIDC_WEB_CLIENT_ID":      strings.TrimSpace(getenv("OIDC_WEB_CLIENT_ID")),
		"OIDC_WEB_CLIENT_SECRET":  strings.TrimSpace(getenv("OIDC_WEB_CLIENT_SECRET")),
		"OIDC_ELECTRON_CLIENT_ID": strings.TrimSpace(getenv("OIDC_ELECTRON_CLIENT_ID")),
		"OIDC_WEB_REDIRECT_URI":   strings.TrimSpace(getenv("OIDC_WEB_REDIRECT_URI")),
		"BUDDY_PUBLIC_ORIGIN":     strings.TrimSpace(getenv("BUDDY_PUBLIC_ORIGIN")),
		"DATABASE_URL":            strings.TrimSpace(getenv("DATABASE_URL")),
	}
	configured := false
	for _, value := range values {
		configured = configured || value != ""
	}
	production := strings.EqualFold(strings.TrimSpace(getenv("BUDDY_ENV")), "production")
	if !configured && !production {
		return AuthConfig{SessionCookie: defaultSessionCookie, CSRFCookie: defaultCSRFCookie, SessionTTL: defaultSessionTTL}, nil
	}
	for _, name := range []string{
		"OIDC_ISSUER",
		"OIDC_WEB_CLIENT_ID",
		"OIDC_WEB_CLIENT_SECRET",
		"OIDC_ELECTRON_CLIENT_ID",
		"OIDC_WEB_REDIRECT_URI",
		"BUDDY_PUBLIC_ORIGIN",
		"DATABASE_URL",
	} {
		if values[name] == "" {
			return AuthConfig{}, fmt.Errorf("%s is required when account authentication is configured", name)
		}
	}
	issuer, err := validateOriginURL(values["OIDC_ISSUER"], "OIDC_ISSUER")
	if err != nil {
		return AuthConfig{}, err
	}
	publicOrigin, err := validateOriginURL(values["BUDDY_PUBLIC_ORIGIN"], "BUDDY_PUBLIC_ORIGIN")
	if err != nil {
		return AuthConfig{}, err
	}
	if publicOrigin.Scheme != "https" && !isLoopbackHost(publicOrigin.Hostname()) {
		return AuthConfig{}, errors.New("BUDDY_PUBLIC_ORIGIN must use HTTPS except for loopback development")
	}
	redirect, err := url.Parse(values["OIDC_WEB_REDIRECT_URI"])
	if err != nil || redirect == nil || redirect.User != nil || redirect.Fragment != "" || redirect.RawQuery != "" || redirect.Path != "/v1/auth/callback" {
		return AuthConfig{}, errors.New("OIDC_WEB_REDIRECT_URI must be an exact /v1/auth/callback URL")
	}
	if originOf(redirect) != originOf(publicOrigin) {
		return AuthConfig{}, errors.New("OIDC_WEB_REDIRECT_URI must use the exact BUDDY_PUBLIC_ORIGIN")
	}
	if redirect.Scheme != "https" && !isLoopbackHost(redirect.Hostname()) {
		return AuthConfig{}, errors.New("OIDC_WEB_REDIRECT_URI must use HTTPS except for loopback development")
	}
	return AuthConfig{
		Issuer:           issuer.String(),
		WebClientID:      values["OIDC_WEB_CLIENT_ID"],
		WebClientSecret:  values["OIDC_WEB_CLIENT_SECRET"],
		ElectronClientID: values["OIDC_ELECTRON_CLIENT_ID"],
		WebRedirectURL:   redirect.String(),
		PublicOrigin:     publicOrigin.String(),
		DatabaseURL:      values["DATABASE_URL"],
		SessionCookie:    defaultSessionCookie,
		CSRFCookie:       defaultCSRFCookie,
		SessionTTL:       defaultSessionTTL,
		CookieSecure:     publicOrigin.Scheme == "https",
		Enabled:          true,
	}, nil
}

func validateOriginURL(raw, name string) (*url.URL, error) {
	parsed, err := url.Parse(raw)
	if err != nil || parsed == nil || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" || (parsed.Scheme != "https" && parsed.Scheme != "http") {
		return nil, fmt.Errorf("%s must be an absolute HTTP(S) URL", name)
	}
	if parsed.Path != "" && parsed.Path != "/" {
		return nil, fmt.Errorf("%s must be an origin without a path", name)
	}
	parsed.Path = ""
	return parsed, nil
}

func originOf(value *url.URL) string {
	return strings.ToLower(value.Scheme) + "://" + strings.ToLower(value.Host)
}

func isLoopbackHost(host string) bool {
	return strings.EqualFold(host, "localhost") || host == "127.0.0.1" || host == "::1" || strings.EqualFold(host, "[::1]")
}
