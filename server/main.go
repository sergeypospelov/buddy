// Command server serves the statically exported Buddy UI and the Buddy API from
// one loopback origin.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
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
	handler, closeAuthStore, err := runtimeMux(absWeb, configuredTurnAI(), speechSynthesizerFromEnv())
	if err != nil {
		return err
	}
	if closeAuthStore != nil {
		defer closeAuthStore()
	}

	srv := &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
	}
	log.Printf("Buddy server on http://%s, serving %s", addr, absWeb)
	return srv.ListenAndServe()
}

func newMux(webDir string) http.Handler {
	return newMuxWithAI(webDir, configuredTurnAI())
}

func configuredTurnAI() TurnAI {
	var ai TurnAI
	if key := os.Getenv("GROQ_API_KEY"); key != "" {
		ai = NewGroq(key)
	}
	if ai == nil {
		ai = e2eAI()
	}
	return ai
}

func newMuxWithAI(webDir string, ai TurnAI) http.Handler {
	return newMuxWithServices(webDir, ai, speechSynthesizerFromEnv())
}

func newMuxWithServices(webDir string, ai TurnAI, synthesizer SpeechSynthesizer) http.Handler {
	handler, _, err := runtimeMuxWithAuth(webDir, ai, synthesizer, nil)
	if err != nil {
		panic(err)
	}
	return handler
}

func runtimeMux(webDir string, ai TurnAI, synthesizer SpeechSynthesizer) (http.Handler, func(), error) {
	if auth, enabled := e2eAuthFromEnv(); enabled {
		handler, _, err := runtimeMuxWithAuth(webDir, ai, synthesizer, auth)
		return handler, nil, err
	}
	config, err := loadAuthConfigFromEnv()
	if err != nil {
		return nil, nil, err
	}
	if !config.Enabled {
		handler, _, err := runtimeMuxWithAuth(webDir, ai, synthesizer, nil)
		return handler, nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	store, err := OpenPostgresAccountStore(ctx, config.DatabaseURL)
	if err != nil {
		return nil, nil, err
	}
	oidcClient, err := NewDiscoveredOIDCClient(ctx, config.Issuer)
	if err != nil {
		_ = store.Close()
		return nil, nil, err
	}
	handler, _, err := runtimeMuxWithAuth(webDir, ai, synthesizer, NewAuthService(config, store, oidcClient))
	if err != nil {
		_ = store.Close()
		return nil, nil, err
	}
	cleanupAudio, audioErr := configuredPrivateAudioStore()
	if audioErr != nil {
		_ = store.Close()
		return nil, nil, fmt.Errorf("configure audio cleanup: %w", audioErr)
	}
	cleanupContext, stopCleanup := context.WithCancel(context.Background())
	cleanupDone := make(chan struct{})
	workspace := store.Workspace().(*PostgresWorkspaceStore)
	go func() {
		defer close(cleanupDone)
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for {
			ctx, cancel := context.WithTimeout(cleanupContext, 30*time.Second)
			_ = workspace.ProcessAudioCleanup(ctx, cleanupAudio)
			cancel()
			select {
			case <-cleanupContext.Done():
				return
			case <-ticker.C:
			}
		}
	}()
	return handler, func() { stopCleanup(); <-cleanupDone; _ = store.Close() }, nil
}

func runtimeMuxWithAuth(webDir string, ai TurnAI, synthesizer SpeechSynthesizer, auth *AuthService) (http.Handler, *http.ServeMux, error) {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", handleHealth)
	mux.Handle("/v1/partners", methodHandler(http.MethodGet, newPartnersHandler()))
	var workspace WorkspaceStore
	var privateAudio PrivateAudioStore
	var principalAuth PrincipalAuthenticator
	if auth != nil {
		principalAuth = auth
		if provider, ok := auth.Store.(interface{ Workspace() WorkspaceStore }); ok {
			workspace = provider.Workspace()
			if workspace != nil {
				var audioErr error
				if testAudio, ok := auth.Store.(interface{ TestPrivateAudioStore() PrivateAudioStore }); ok {
					privateAudio = testAudio.TestPrivateAudioStore()
				} else {
					privateAudio, audioErr = configuredPrivateAudioStore()
				}
				if audioErr != nil {
					return nil, nil, fmt.Errorf("configure private audio storage: %w", audioErr)
				}
				registerWorkspaceRoutes(mux, auth, workspace, privateAudio, ai)
			}
		}
	}
	turnHandler := newTurnHandlerWithWorkspace(ai, workspace)
	if principalAuth != nil {
		turnHandler = optionalPrincipalHandler(principalAuth, turnHandler)
	}
	mux.Handle("/v1/turns", methodHandler(http.MethodPost, turnHandler))
	mux.Handle("/v1/replies", methodHandler(http.MethodPost, newReplyHandler(ai)))
	mux.Handle("/v1/reviews", methodHandler(http.MethodPost, newReviewHandler(asReviewGenerator(ai))))
	mux.Handle("/v1/reviews/words", methodHandler(http.MethodPost, newWordFeedbackHandler(asWordTranscriber(ai))))
	mux.Handle("/v1/practice/exercises", methodHandler(http.MethodPost, newPracticeExerciseHandler(asPracticeGenerator(ai))))
	mux.Handle("/v1/practice/exercises/", methodHandler(http.MethodPost, newPracticeAttemptHandler(asPracticeGenerator(ai))))
	mux.Handle("/v1/speech", methodHandler(http.MethodPost, newSpeechHandler(synthesizer)))
	mux.Handle("/", http.FileServerFS(os.DirFS(webDir)))
	if auth == nil {
		registerDisabledAuth(mux)
	} else {
		auth.Register(mux)
		registerE2EAuthRoutes(mux, auth.OIDC)
	}
	return mux, mux, nil
}

func configuredPrivateAudioStore() (PrivateAudioStore, error) {
	endpoint := os.Getenv("BUDDY_AUDIO_S3_ENDPOINT")
	if endpoint != "" {
		return NewS3PrivateAudioStore(endpoint, os.Getenv("BUDDY_AUDIO_S3_BUCKET"), os.Getenv("BUDDY_AUDIO_S3_REGION"), os.Getenv("BUDDY_AUDIO_S3_ACCESS_KEY"), os.Getenv("BUDDY_AUDIO_S3_SECRET_KEY"))
	}
	if strings.EqualFold(os.Getenv("BUDDY_ENV"), "production") {
		return nil, fmt.Errorf("BUDDY_AUDIO_S3_ENDPOINT and bucket credentials are required in production")
	}
	root := os.Getenv("BUDDY_AUDIO_DIR")
	if root == "" {
		root = "./data/audio"
	}
	return NewFileAudioStore(root)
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
