package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPartnersEndpointReturnsPublicProfiles(t *testing.T) {
	request := httptest.NewRequest(http.MethodGet, "/v1/partners", nil)
	response := httptest.NewRecorder()
	newMux(writeWebBuild(t)).ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", response.Code, http.StatusOK)
	}
	if got := response.Header().Get("Content-Type"); got != "application/json" {
		t.Fatalf("Content-Type = %q, want application/json", got)
	}

	var got []map[string]any
	if err := json.NewDecoder(response.Body).Decode(&got); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(got) < 2 {
		t.Fatalf("got %d profiles, want at least two", len(got))
	}
	profiles := make(map[string]map[string]any, len(got))
	for _, profile := range got {
		id, _ := profile["id"].(string)
		profiles[id] = profile
		if _, ok := profile["system_instructions"]; ok {
			t.Errorf("public profile %q leaked system instructions", id)
		}
		if _, ok := profile["SystemInstructions"]; ok {
			t.Errorf("public profile %q leaked system instructions", id)
		}
		for _, field := range []string{"name", "description", "avatar"} {
			if value, ok := profile[field].(string); !ok || strings.TrimSpace(value) == "" {
				t.Errorf("profile %q has no public %s", id, field)
			}
		}
	}
	for id, wantName := range map[string]string{"teacher": "Emma — преподаватель", "barista": "Alex — бариста"} {
		profile, ok := profiles[id]
		if !ok {
			t.Errorf("missing %s profile", id)
			continue
		}
		if profile["name"] != wantName {
			t.Errorf("%s name = %v, want %q", id, profile["name"], wantName)
		}
	}
}

func TestPartnersEndpointAllowsOnlyGET(t *testing.T) {
	request := httptest.NewRequest(http.MethodPost, "/v1/partners", nil)
	response := httptest.NewRecorder()
	newMux(writeWebBuild(t)).ServeHTTP(response, request)
	if response.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status = %d, want %d", response.Code, http.StatusMethodNotAllowed)
	}
}
