package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestFileAudioStoreKeepsObjectsPrivateAndRejectsUnsafeKeys(t *testing.T) {
	store, err := NewFileAudioStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Put(context.Background(), "opaque-object", []byte("recording"), "audio/webm"); err != nil {
		t.Fatal(err)
	}
	file, err := store.Open(context.Background(), "opaque-object")
	if err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(file)
	_ = file.Close()
	if err != nil || string(data) != "recording" {
		t.Fatalf("audio round trip=%q err=%v", data, err)
	}
	if _, err := store.Open(context.Background(), "../outside"); err == nil {
		t.Fatal("accepted path traversal object key")
	}
	if err := store.Put(context.Background(), "bad-media", []byte("recording"), "audio/mpeg"); err == nil {
		t.Fatal("accepted unsupported media")
	}
	if err := store.Delete(context.Background(), "opaque-object"); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Open(context.Background(), "opaque-object"); !os.IsNotExist(err) {
		t.Fatalf("deleted object still available: %v", err)
	}
}

func TestS3PrivateAudioStoreSignsPrivateRequests(t *testing.T) {
	t.Setenv("BUDDY_ENV", "development")
	var gotPath, gotAuthorization string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuthorization = r.Header.Get("Authorization")
		if r.Method == http.MethodGet {
			_, _ = w.Write([]byte("original"))
		}
	}))
	defer server.Close()
	store, err := NewS3PrivateAudioStore(server.URL, "private-bucket", "test-region", "access-sentinel", "secret-sentinel")
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Put(context.Background(), "opaque-key", []byte("recording"), "audio/webm"); err != nil {
		t.Fatal(err)
	}
	if gotPath != "/private-bucket/opaque-key" || !strings.Contains(gotAuthorization, "AWS4-HMAC-SHA256") || !strings.Contains(gotAuthorization, "access-sentinel") {
		t.Fatalf("unexpected signed request path=%q auth=%q", gotPath, gotAuthorization)
	}
	reader, err := store.Open(context.Background(), "opaque-key")
	if err != nil {
		t.Fatal(err)
	}
	audio, err := io.ReadAll(reader)
	_ = reader.Close()
	if err != nil || string(audio) != "original" {
		t.Fatalf("private S3 read=%q err=%v", audio, err)
	}
}

func TestProductionPrivateAudioRequiresS3OverHTTPS(t *testing.T) {
	t.Setenv("BUDDY_ENV", "production")
	if _, err := NewS3PrivateAudioStore("http://storage.example", "bucket", "region", "key", "secret"); err == nil {
		t.Fatal("production accepted plaintext S3 endpoint")
	}
	if _, err := configuredPrivateAudioStore(); err == nil {
		t.Fatal("production accepted local ephemeral storage without S3 configuration")
	}
}
