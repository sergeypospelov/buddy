package main

import (
	"net/http"
	"os"
	"strings"
	"time"
)

// The public Supabase key identifies the project. Only a verified user token
// grants access to the hosted speech API. Local offline tests need no account.
func hosted(next http.Handler) http.Handler {
	url, key := os.Getenv("NEXT_PUBLIC_SUPABASE_URL"), os.Getenv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY")
	if os.Getenv("BUDDY_HOSTED") != "1" {
		return next
	}
	if !strings.HasPrefix(url, "https://") || !strings.HasPrefix(key, "sb_publishable_") {
		panic("configure Supabase URL and publishable key")
	}
	client := &http.Client{Timeout: 8*time.Second}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost || strings.HasPrefix(r.URL.Path, "/v1/") {
			token := r.Header.Get("Authorization")
			if !strings.HasPrefix(token, "Bearer ") {
				w.WriteHeader(401)
				return
			}
			req, err := http.NewRequestWithContext(r.Context(), "GET", url+"/auth/v1/user", nil)
			if err != nil {
				w.WriteHeader(503)
				return
			}
			req.Header.Set("Authorization", token)
			req.Header.Set("apikey", key)
			res, err := client.Do(req)
			if err != nil {
				w.WriteHeader(503)
				return
			}
			res.Body.Close()
			if res.StatusCode != 200 {
				w.WriteHeader(401)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}
