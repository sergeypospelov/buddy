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
	addr := flag.String("addr", "127.0.0.1:8080", "loopback address to listen on")
	webDir := flag.String("web", "desktop/out", "directory with the exported Next.js build")
	flag.Parse()

	if err := run(*addr, *webDir); err != nil {
		log.Fatal(err)
	}
}

func run(addr, webDir string) error {
	absWeb, err := filepath.Abs(webDir)
	if err != nil {
		return fmt.Errorf("resolve web directory: %w", err)
	}
	if _, err := os.Stat(filepath.Join(absWeb, "index.html")); err != nil {
		return fmt.Errorf("web build not found in %s: %w (run \"cd desktop && npm run build:ui\")", absWeb, err)
	}

	srv := &http.Server{
		Addr:              addr,
		Handler:           newMux(absWeb),
		ReadHeaderTimeout: 5 * time.Second,
	}
	log.Printf("Buddy server on http://%s, serving %s", addr, absWeb)
	return srv.ListenAndServe()
}

func newMux(webDir string) http.Handler {
	var ai TurnAI
	if key := os.Getenv("GROQ_API_KEY"); key != "" {
		ai = NewGroq(key)
	}
	if ai == nil {
		ai = e2eAI()
	}
	return newMuxWithAI(webDir, ai)
}

func newMuxWithAI(webDir string, ai TurnAI) http.Handler {
	return newMuxWithServices(webDir, ai, speechSynthesizerFromEnv())
}

func newMuxWithServices(webDir string, ai TurnAI, synthesizer SpeechSynthesizer) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", handleHealth)
	mux.Handle("/v1/partners", methodHandler(http.MethodGet, newPartnersHandler()))
	mux.Handle("/v1/turns", methodHandler(http.MethodPost, newTurnHandler(ai)))
	mux.Handle("/v1/replies", methodHandler(http.MethodPost, newReplyHandler(ai)))
	mux.Handle("/v1/reviews", methodHandler(http.MethodPost, newReviewHandler(asReviewGenerator(ai))))
	mux.Handle("/v1/reviews/words", methodHandler(http.MethodPost, newWordFeedbackHandler(asWordTranscriber(ai))))
	mux.Handle("/v1/practice/exercises", methodHandler(http.MethodPost, newPracticeExerciseHandler(asPracticeGenerator(ai))))
	mux.Handle("/v1/practice/exercises/", methodHandler(http.MethodPost, newPracticeAttemptHandler(asPracticeGenerator(ai))))
	mux.Handle("/v1/speech", methodHandler(http.MethodPost, newSpeechHandler(synthesizer)))
	mux.Handle("/", http.FileServerFS(os.DirFS(webDir)))
	return mux
}

func asReviewGenerator(ai TurnAI) ReviewGenerator {
	generator, _ := ai.(ReviewGenerator)
	return generator
}

func asWordTranscriber(ai TurnAI) WordTranscriber {
	transcriber, _ := ai.(WordTranscriber)
	return transcriber
}

func asPracticeGenerator(ai TurnAI) PracticeGenerator {
	generator, _ := ai.(PracticeGenerator)
	return generator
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
