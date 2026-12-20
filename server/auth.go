package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

const (
	sessionCookie    = "buddy_session"
	oauthStateCookie = "buddy_oauth_state"
)

type authState struct {
	created time.Time
}

var googleStates = struct {
	sync.Mutex
	items map[string]authState
}{items: map[string]authState{}}

func googleClientID() string     { return os.Getenv("GOOGLE_CLIENT_ID") }
func googleClientSecret() string { return os.Getenv("GOOGLE_CLIENT_SECRET") }

func googleConfigured() bool {
	return googleClientID() != "" && googleClientSecret() != ""
}

// devAuthAvailable controls the passwordless email login. BUDDY_DEV_AUTH=1
// enables it explicitly everywhere (only for trusted machines), while
// BUDDY_DEV_AUTH=0 disables it completely. By default it is limited to direct
// loopback connections: a request that arrived through a reverse proxy is not
// treated as local even when the proxy itself runs on loopback.
func devAuthAvailable(r *http.Request) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("BUDDY_DEV_AUTH"))) {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	}
	for _, header := range []string{"Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Real-IP", "CF-Connecting-IP"} {
		if strings.TrimSpace(r.Header.Get(header)) != "" {
			return false
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}

func sessionToken(r *http.Request) string {
	if header := r.Header.Get("Authorization"); strings.HasPrefix(header, "Bearer ") {
		if token := strings.TrimSpace(strings.TrimPrefix(header, "Bearer ")); token != "" {
			return token
		}
	}
	if cookie, err := r.Cookie(sessionCookie); err == nil {
		return cookie.Value
	}
	return ""
}

func userFromRequest(store *Store, r *http.Request) *User {
	if store == nil {
		return nil
	}
	return store.UserByToken(sessionToken(r))
}

func requireUser(w http.ResponseWriter, r *http.Request, store *Store) (*User, bool) {
	if store == nil {
		writeJSONError(w, http.StatusUnauthorized, "auth_required")
		return nil, false
	}
	user := userFromRequest(store, r)
	if user == nil {
		writeJSONError(w, http.StatusUnauthorized, "auth_required")
		return nil, false
	}
	return user, true
}

func writeJSONError(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]string{"code": code})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(value); err != nil {
		fmt.Fprintf(os.Stderr, "write JSON response: %v\n", err)
	}
}

func requestIsHTTPS(r *http.Request) bool {
	return r.TLS != nil ||
		strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") ||
		strings.HasPrefix(baseURL(r), "https://")
}

func setSessionCookie(w http.ResponseWriter, r *http.Request, token string) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookie,
		Value:    token,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   requestIsHTTPS(r),
		MaxAge:   30 * 24 * 60 * 60,
	})
}

func clearSessionCookie(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookie,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   requestIsHTTPS(r),
		MaxAge:   -1,
		Expires:  time.Unix(1, 0),
	})
}

func clearOAuthStateCookie(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{
		Name:     oauthStateCookie,
		Value:    "",
		Path:     "/v1/auth/google",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   requestIsHTTPS(r),
		MaxAge:   -1,
		Expires:  time.Unix(1, 0),
	})
}

func handleAuthProviders(store *Store) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{
			"google": googleConfigured(),
			"dev":    store != nil && devAuthAvailable(r),
		})
	})
}

func handleDevAuth(store *Store) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return
		}
		if store == nil || !devAuthAvailable(r) {
			writeJSONError(w, http.StatusForbidden, "dev_auth_disabled")
			return
		}
		var body struct {
			Email string `json:"email"`
			Name  string `json:"name"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4<<10)).Decode(&body); err != nil {
			writeJSONError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		email := strings.TrimSpace(strings.ToLower(body.Email))
		if len(email) < 3 || len(email) > 254 || !strings.Contains(email, "@") || strings.ContainsAny(email, " \t\r\n") {
			writeJSONError(w, http.StatusBadRequest, "invalid_email")
			return
		}
		name := strings.TrimSpace(body.Name)
		if name == "" {
			name = strings.Split(email, "@")[0]
		}
		user := store.UpsertUser(email, name, "")
		token := store.CreateSession(user.ID)
		setSessionCookie(w, r, token)
		writeJSON(w, http.StatusOK, map[string]any{"token": token, "user": user})
	})
}

func handleLogout(store *Store) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return
		}
		if store != nil {
			store.DeleteSession(sessionToken(r))
		}
		clearSessionCookie(w, r)
		w.WriteHeader(http.StatusNoContent)
	})
}

func handleMe(store *Store) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, ok := requireUser(w, r, store)
		if !ok {
			return
		}
		switch r.Method {
		case http.MethodGet:
			writeJSON(w, http.StatusOK, map[string]any{"user": user})
		case http.MethodPut:
			var body Settings
			if err := json.NewDecoder(io.LimitReader(r.Body, 4<<10)).Decode(&body); err != nil {
				writeJSONError(w, http.StatusBadRequest, "invalid_request")
				return
			}
			updated := store.UpdateSettings(user.ID, body)
			if updated == nil {
				writeJSONError(w, http.StatusUnauthorized, "auth_required")
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"user": updated})
		default:
			w.Header().Set("Allow", "GET, PUT")
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed")
		}
	})
}

func handleMemories(store *Store) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, ok := requireUser(w, r, store)
		if !ok {
			return
		}
		path := strings.TrimPrefix(r.URL.Path, "/v1/memories")
		id := strings.Trim(path, "/")
		switch {
		case id == "" && r.Method == http.MethodGet:
			writeJSON(w, http.StatusOK, map[string]any{"memories": store.Memories(user.ID)})
		case id == "":
			w.Header().Set("Allow", http.MethodGet)
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed")
		case r.Method == http.MethodPut:
			var body struct {
				Text string `json:"text"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 2<<10)).Decode(&body); err != nil {
				writeJSONError(w, http.StatusBadRequest, "invalid_request")
				return
			}
			if !store.UpdateFact(user.ID, id, body.Text) {
				writeJSONError(w, http.StatusNotFound, "not_found")
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"memories": store.Memories(user.ID)})
		case r.Method == http.MethodDelete:
			if !store.DeleteFact(user.ID, id) {
				writeJSONError(w, http.StatusNotFound, "not_found")
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"memories": store.Memories(user.ID)})
		default:
			w.Header().Set("Allow", "GET, PUT, DELETE")
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed")
		}
	})
}

func baseURL(r *http.Request) string {
	if public := strings.TrimRight(os.Getenv("BUDDY_PUBLIC_URL"), "/"); public != "" {
		return public
	}
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	if forwarded := r.Header.Get("X-Forwarded-Proto"); forwarded == "https" || forwarded == "http" {
		scheme = forwarded
	}
	host := r.Host
	if forwarded := r.Header.Get("X-Forwarded-Host"); forwarded != "" {
		host = forwarded
	}
	return scheme + "://" + host
}

func handleGoogleStart(store *Store) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return
		}
		if !googleConfigured() || store == nil {
			writeJSONError(w, http.StatusServiceUnavailable, "oauth_unavailable")
			return
		}
		state := newID()
		now := time.Now()
		googleStates.Lock()
		for key, item := range googleStates.items {
			if now.Sub(item.created) > 10*time.Minute {
				delete(googleStates.items, key)
			}
		}
		googleStates.items[state] = authState{created: now}
		googleStates.Unlock()
		// Bind the one-time state to this browser so a callback link created by
		// another session cannot complete sign-in here.
		http.SetCookie(w, &http.Cookie{
			Name:     oauthStateCookie,
			Value:    state,
			Path:     "/v1/auth/google",
			HttpOnly: true,
			SameSite: http.SameSiteLaxMode,
			Secure:   requestIsHTTPS(r),
			MaxAge:   600,
		})

		redirect := baseURL(r) + "/v1/auth/google/callback"
		query := url.Values{
			"client_id":     {googleClientID()},
			"redirect_uri":  {redirect},
			"response_type": {"code"},
			"scope":         {"openid email profile"},
			"state":         {state},
			"prompt":        {"select_account"},
		}
		http.Redirect(w, r, "https://accounts.google.com/o/oauth2/v2/auth?"+query.Encode(), http.StatusFound)
	})
}

func handleGoogleCallback(store *Store) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		state := r.URL.Query().Get("state")
		code := r.URL.Query().Get("code")
		stateCookie, cookieErr := r.Cookie(oauthStateCookie)
		clearOAuthStateCookie(w, r)
		if state == "" || cookieErr != nil || subtle.ConstantTimeCompare([]byte(stateCookie.Value), []byte(state)) != 1 {
			writeJSONError(w, http.StatusBadRequest, "invalid_oauth_state")
			return
		}
		googleStates.Lock()
		item, ok := googleStates.items[state]
		delete(googleStates.items, state)
		googleStates.Unlock()
		if !ok || time.Since(item.created) > 10*time.Minute || code == "" {
			writeJSONError(w, http.StatusBadRequest, "invalid_oauth_state")
			return
		}
		email, name, picture, err := exchangeGoogleCode(r.Context(), code, baseURL(r)+"/v1/auth/google/callback")
		if err != nil {
			writeJSONError(w, http.StatusBadGateway, "oauth_failed")
			return
		}
		user := store.UpsertUser(email, name, picture)
		token := store.CreateSession(user.ID)
		setSessionCookie(w, r, token)
		http.Redirect(w, r, "/v1/auth/close#token="+url.QueryEscape(token), http.StatusFound)
	})
}

func exchangeGoogleCode(ctx context.Context, code, redirect string) (email, name, picture string, err error) {
	form := url.Values{
		"code":          {code},
		"client_id":     {googleClientID()},
		"client_secret": {googleClientSecret()},
		"redirect_uri":  {redirect},
		"grant_type":    {"authorization_code"},
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://oauth2.googleapis.com/token", strings.NewReader(form.Encode()))
	if err != nil {
		return "", "", "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	response, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", "", "", err
	}
	defer response.Body.Close()
	var token struct {
		AccessToken string `json:"access_token"`
	}
	if response.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&token) != nil || token.AccessToken == "" {
		return "", "", "", fmt.Errorf("token exchange failed: %d", response.StatusCode)
	}
	infoReq, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://openidconnect.googleapis.com/v1/userinfo", nil)
	if err != nil {
		return "", "", "", err
	}
	infoReq.Header.Set("Authorization", "Bearer "+token.AccessToken)
	infoResponse, err := http.DefaultClient.Do(infoReq)
	if err != nil {
		return "", "", "", err
	}
	defer infoResponse.Body.Close()
	var info struct {
		Email   string `json:"email"`
		Name    string `json:"name"`
		Picture string `json:"picture"`
	}
	if infoResponse.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(infoResponse.Body, 1<<20)).Decode(&info) != nil || info.Email == "" {
		return "", "", "", fmt.Errorf("userinfo failed: %d", infoResponse.StatusCode)
	}
	return info.Email, info.Name, info.Picture, nil
}

const authClosePage = `<!doctype html><meta charset="utf-8"><title>Buddy</title>
<body style="font:16px system-ui;padding:40px">
<p>Вход выполнен. Возвращаемся в Buddy…</p>
<script>
const token = new URLSearchParams(location.hash.slice(1)).get('token');
if (token) localStorage.setItem('buddy_token', token);
location.replace('/');
</script>`

func handleAuthClose(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	io.WriteString(w, authClosePage)
}
