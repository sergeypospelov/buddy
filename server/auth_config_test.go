package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func configFrom(values map[string]string) (AuthConfig, error) {
	return parseAuthConfig(func(key string) string { return values[key] })
}

func completeAuthEnv() map[string]string {
	return map[string]string{
		"BUDDY_ENV":               "production",
		"OIDC_ISSUER":             "https://accounts.google.com",
		"OIDC_WEB_CLIENT_ID":      "web-client.example",
		"OIDC_WEB_CLIENT_SECRET":  "server-only-sentinel",
		"OIDC_ELECTRON_CLIENT_ID": "desktop-client.example",
		"OIDC_WEB_REDIRECT_URI":   "https://buddy.example/v1/auth/callback",
		"BUDDY_PUBLIC_ORIGIN":     "https://buddy.example",
		"DATABASE_URL":            "postgres://local-test.invalid/buddy",
	}
}

func TestAuthConfigAllowsUnconfiguredLocalGuestMode(t *testing.T) {
	config, err := configFrom(map[string]string{})
	if err != nil {
		t.Fatal(err)
	}
	if config.Enabled {
		t.Fatal("account auth must be disabled when no auth settings are present")
	}
}

func TestAuthConfigRejectsMissingProductionSettings(t *testing.T) {
	_, err := configFrom(map[string]string{"BUDDY_ENV": "production"})
	if err == nil || !strings.Contains(err.Error(), "OIDC_") {
		t.Fatalf("expected a missing production OIDC setting error, got %v", err)
	}
}

func TestAuthConfigRequiresCompleteConfigurationOnceEnabled(t *testing.T) {
	values := completeAuthEnv()
	delete(values, "OIDC_WEB_CLIENT_SECRET")
	_, err := configFrom(values)
	if err == nil || !strings.Contains(err.Error(), "OIDC_WEB_CLIENT_SECRET") {
		t.Fatalf("expected missing web secret error, got %v", err)
	}
}

func TestAuthConfigRequiresHTTPSAndExactRedirectOrigin(t *testing.T) {
	tests := []struct {
		name   string
		change func(map[string]string)
	}{
		{"remote http", func(values map[string]string) {
			values["BUDDY_PUBLIC_ORIGIN"] = "http://buddy.example"
			values["OIDC_WEB_REDIRECT_URI"] = "http://buddy.example/v1/auth/callback"
		}},
		{"redirect host mismatch", func(values map[string]string) {
			values["OIDC_WEB_REDIRECT_URI"] = "https://other.example/v1/auth/callback"
		}},
		{"redirect query", func(values map[string]string) {
			values["OIDC_WEB_REDIRECT_URI"] = "https://buddy.example/v1/auth/callback?next=/"
		}},
		{"redirect path", func(values map[string]string) { values["OIDC_WEB_REDIRECT_URI"] = "https://buddy.example/callback" }},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			values := completeAuthEnv()
			test.change(values)
			if _, err := configFrom(values); err == nil {
				t.Fatal("expected invalid auth origin to be rejected")
			}
		})
	}
}

func TestAuthConfigAllowsHTTPOnlyForLoopbackDevelopment(t *testing.T) {
	values := completeAuthEnv()
	values["BUDDY_ENV"] = "development"
	values["BUDDY_PUBLIC_ORIGIN"] = "http://127.0.0.1:8080"
	values["OIDC_WEB_REDIRECT_URI"] = "http://127.0.0.1:8080/v1/auth/callback"
	config, err := configFrom(values)
	if err != nil {
		t.Fatal(err)
	}
	if config.CookieSecure || !config.Enabled {
		t.Fatalf("unexpected loopback cookie policy: %+v", config)
	}
}

func TestRendererAndBuildInputsContainNoWebClientSecret(t *testing.T) {
	paths := []string{"../desktop/app/page.tsx", "../desktop/main/main.ts", "../desktop/main/preload.ts", "../desktop/package.json", "../desktop/next.config.mjs"}
	for _, path := range paths {
		data, err := os.ReadFile(filepath.Clean(path))
		if err != nil {
			if os.IsNotExist(err) && filepath.Base(path) == "preload.ts" {
				continue
			}
			t.Fatal(err)
		}
		if strings.Contains(string(data), "server-only-sentinel") || strings.Contains(string(data), "OIDC_WEB_CLIENT_SECRET") {
			t.Errorf("web client secret configuration leaked into client input %s", path)
		}
	}
}
