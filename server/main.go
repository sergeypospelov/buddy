// Command server serves the statically exported Buddy UI and the Buddy API from
// one loopback origin.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

func main() {
	addr := flag.String("addr", "127.0.0.1:8080", "address to listen on")
	webDir := flag.String("web", "desktop/out", "directory with the exported Next.js build")
	dataDir := flag.String("data", defaultDataDir(), "directory with accounts, conversations and recordings")
	tlsCert := flag.String("tls-cert", "", "optional TLS certificate for HTTPS")
	tlsKey := flag.String("tls-key", "", "optional TLS private key for HTTPS")
	flag.Parse()

	if err := runWithData(*addr, *webDir, *dataDir, *tlsCert, *tlsKey); err != nil {
		log.Fatal(err)
	}
}

func defaultDataDir() string {
	if dir := os.Getenv("BUDDY_DATA_DIR"); dir != "" {
		return dir
	}
	return "data"
}

// run is kept for tests that only need the static server.
func run(addr, webDir string) error {
	return runWithData(addr, webDir, "", "", "")
}

func runWithData(addr, webDir, dataDir, tlsCert, tlsKey string) error {
	absWeb, err := filepath.Abs(webDir)
	if err != nil {
		return fmt.Errorf("resolve web directory: %w", err)
	}
	if _, err := os.Stat(filepath.Join(absWeb, "index.html")); err != nil {
		return fmt.Errorf("web build not found in %s: %w (run \"cd desktop && npm run build:ui\")", absWeb, err)
	}
	var store *Store
	if dataDir != "" {
		store, err = NewStore(dataDir)
		if err != nil {
			return fmt.Errorf("open data directory %s: %w", dataDir, err)
		}
	}

	srv := &http.Server{
		Addr:              addr,
		Handler:           newMuxWithStore(absWeb, store),
		ReadHeaderTimeout: 5 * time.Second,
	}
	scheme := "http"
	if tlsCert != "" || tlsKey != "" {
		if tlsCert == "" || tlsKey == "" {
			return fmt.Errorf("both -tls-cert and -tls-key are required")
		}
		scheme = "https"
	}
	log.Printf("Buddy server on %s://%s, serving %s", scheme, addr, absWeb)
	if scheme == "https" {
		return srv.ListenAndServeTLS(tlsCert, tlsKey)
	}
	return srv.ListenAndServe()
}

func newMux(webDir string) http.Handler {
	return newMuxWithStore(webDir, nil)
}

func newMuxWithStore(webDir string, store *Store) http.Handler {
	var ai TurnAI
	if key := os.Getenv("GROQ_API_KEY"); key != "" {
		ai = NewGroq(key)
	}
	if ai == nil {
		ai = e2eAI()
	}
	return newMuxWithAIAndStore(webDir, ai, store)
}

func newMuxWithAI(webDir string, ai TurnAI) http.Handler {
	return newMuxWithAIAndStore(webDir, ai, nil)
}

func newMuxWithAIAndStore(webDir string, ai TurnAI, store *Store) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", handleHealth)
	mux.Handle("/v1/turns", methodHandler(http.MethodPost, newTurnHandlerWithStore(ai, store)))
	mux.Handle("/v1/preview", methodHandler(http.MethodPost, newPreviewHandler(ai)))
	mux.Handle("/v1/topics", methodHandler(http.MethodPost, newTopicHandlerWithStore(ai, store)))
	mux.Handle("/v1/review", handleStatelessReview(ai))
	mux.Handle("/v1/practice", handlePractice(ai))
	mux.Handle("/v1/practice/feedback", handlePracticeFeedback(ai))
	mux.Handle("/v1/auth/providers", handleAuthProviders(store))
	mux.Handle("/v1/auth/dev", handleDevAuth(store))
	mux.Handle("/v1/auth/google/start", handleGoogleStart(store))
	mux.Handle("/v1/auth/google/callback", handleGoogleCallback(store))
	mux.Handle("/v1/auth/logout", handleLogout(store))
	mux.HandleFunc("/v1/auth/close", handleAuthClose)
	mux.Handle("/v1/me", handleMe(store))
	mux.Handle("/v1/memories", handleMemories(store))
	mux.Handle("/v1/memories/", handleMemories(store))
	mux.Handle("/v1/conversations", handleConversations(store))
	mux.Handle("/v1/conversations/", handleConversationItem(store, ai))
	mux.Handle("/v1/stats", handleStats(store))
	mux.Handle("/", http.FileServerFS(os.DirFS(webDir)))
	return mux
}

func methodHandler(method string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != method {
			w.Header().Set("Allow", method)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	if err := json.NewEncoder(w).Encode(map[string]string{"status": "ok"}); err != nil {
		log.Printf("write health response: %v", err)
	}
}
