package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type PrivateAudioStore interface {
	Put(context.Context, string, []byte, string) error
	Open(context.Context, string) (io.ReadCloser, error)
	Delete(context.Context, string) error
}

// FileAudioStore is a private local implementation for development and single-host deployments.
// Production deployments can replace it with an S3-compatible implementation without changing API authorization.
type FileAudioStore struct{ root string }

type S3PrivateAudioStore struct {
	endpoint                             *url.URL
	bucket, region, accessKey, secretKey string
	client                               *http.Client
}

func NewS3PrivateAudioStore(endpoint, bucket, region, accessKey, secretKey string) (*S3PrivateAudioStore, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u == nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || bucket == "" || region == "" || accessKey == "" || secretKey == "" {
		return nil, errors.New("invalid private S3 configuration")
	}
	if strings.EqualFold(os.Getenv("BUDDY_ENV"), "production") && u.Scheme != "https" {
		return nil, errors.New("private S3 endpoint must use HTTPS in production")
	}
	return &S3PrivateAudioStore{endpoint: u, bucket: bucket, region: region, accessKey: accessKey, secretKey: secretKey, client: &http.Client{Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}, nil
}

func (s *S3PrivateAudioStore) objectURL(key string) (*url.URL, error) {
	if key == "" || strings.ContainsAny(key, "/\\") || strings.HasPrefix(key, ".") {
		return nil, errors.New("invalid private object key")
	}
	u := *s.endpoint
	u.Path = strings.TrimRight(u.Path, "/") + "/" + url.PathEscape(s.bucket) + "/" + url.PathEscape(key)
	u.RawPath = ""
	return &u, nil
}
func (s *S3PrivateAudioStore) request(ctx context.Context, method, key string, body []byte, contentType string) (*http.Response, error) {
	u, err := s.objectURL(key)
	if err != nil {
		return nil, err
	}
	payload := sha256.Sum256(body)
	payloadHash := hex.EncodeToString(payload[:])
	now := time.Now().UTC()
	amzDate := now.Format("20060102T150405Z")
	date := now.Format("20060102")
	req, err := http.NewRequestWithContext(ctx, method, u.String(), strings.NewReader(string(body)))
	if err != nil {
		return nil, errors.New("create private object request")
	}
	req.Header.Set("X-Amz-Date", amzDate)
	req.Header.Set("X-Amz-Content-Sha256", payloadHash)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	canonicalHeaders := "host:" + u.Host + "\n" + "x-amz-content-sha256:" + payloadHash + "\n" + "x-amz-date:" + amzDate + "\n"
	signedHeaders := "host;x-amz-content-sha256;x-amz-date"
	if contentType != "" {
		canonicalHeaders = "content-type:" + contentType + "\n" + canonicalHeaders
		signedHeaders = "content-type;" + signedHeaders
	}
	canonicalRequest := method + "\n" + u.EscapedPath() + "\n\n" + canonicalHeaders + "\n" + signedHeaders + "\n" + payloadHash
	canonicalHash := sha256.Sum256([]byte(canonicalRequest))
	scope := date + "/" + s.region + "/s3/aws4_request"
	toSign := "AWS4-HMAC-SHA256\n" + amzDate + "\n" + scope + "\n" + hex.EncodeToString(canonicalHash[:])
	dateKey := hmacSHA256([]byte("AWS4"+s.secretKey), date)
	regionKey := hmacSHA256(dateKey, s.region)
	serviceKey := hmacSHA256(regionKey, "s3")
	signingKey := hmacSHA256(serviceKey, "aws4_request")
	signature := hex.EncodeToString(hmacSHA256(signingKey, toSign))
	req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+s.accessKey+"/"+scope+", SignedHeaders="+signedHeaders+", Signature="+signature)
	response, err := s.client.Do(req)
	if err != nil {
		return nil, errors.New("private object storage request failed")
	}
	return response, nil
}
func hmacSHA256(key []byte, value string) []byte {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(value))
	return mac.Sum(nil)
}
func (s *S3PrivateAudioStore) Put(ctx context.Context, key string, data []byte, contentType string) error {
	if contentType != "audio/webm" || len(data) == 0 || len(data) > maxTurnAudio {
		return errors.New("unsupported private audio")
	}
	r, e := s.request(ctx, http.MethodPut, key, data, contentType)
	if e != nil {
		return e
	}
	defer r.Body.Close()
	if r.StatusCode < 200 || r.StatusCode >= 300 {
		return fmt.Errorf("private object store returned %d", r.StatusCode)
	}
	return nil
}
func (s *S3PrivateAudioStore) Open(ctx context.Context, key string) (io.ReadCloser, error) {
	r, e := s.request(ctx, http.MethodGet, key, nil, "")
	if e != nil {
		return nil, e
	}
	if r.StatusCode != http.StatusOK {
		r.Body.Close()
		return nil, errors.New("private object not found")
	}
	return r.Body, nil
}
func (s *S3PrivateAudioStore) Delete(ctx context.Context, key string) error {
	r, e := s.request(ctx, http.MethodDelete, key, nil, "")
	if e != nil {
		return e
	}
	defer r.Body.Close()
	if r.StatusCode == http.StatusNotFound || r.StatusCode >= 200 && r.StatusCode < 300 {
		return nil
	}
	return fmt.Errorf("private object store returned %d", r.StatusCode)
}

func NewFileAudioStore(root string) (*FileAudioStore, error) {
	if strings.TrimSpace(root) == "" {
		return nil, errors.New("private audio directory is required")
	}
	abs, err := filepath.Abs(root)
	if err != nil {
		return nil, errors.New("resolve private audio directory")
	}
	if err := os.MkdirAll(abs, 0700); err != nil {
		return nil, errors.New("create private audio directory")
	}
	if err := os.Chmod(abs, 0700); err != nil {
		return nil, errors.New("protect private audio directory")
	}
	return &FileAudioStore{root: abs}, nil
}
func (s *FileAudioStore) path(key string) (string, error) {
	if key == "" || filepath.Base(key) != key || strings.ContainsAny(key, "/\\") || strings.HasPrefix(key, ".") {
		return "", errors.New("invalid private object key")
	}
	return filepath.Join(s.root, key), nil
}
func (s *FileAudioStore) Put(_ context.Context, key string, data []byte, contentType string) error {
	if contentType != "audio/webm" || len(data) == 0 || len(data) > maxTurnAudio {
		return errors.New("unsupported private audio")
	}
	path, err := s.path(key)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return fmt.Errorf("create private audio: %w", err)
	}
	_, writeErr := f.Write(data)
	closeErr := f.Close()
	if writeErr != nil {
		_ = os.Remove(path)
		return errors.New("write private audio")
	}
	if closeErr != nil {
		_ = os.Remove(path)
		return errors.New("close private audio")
	}
	return nil
}
func (s *FileAudioStore) Open(_ context.Context, key string) (io.ReadCloser, error) {
	path, err := s.path(key)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	return f, nil
}
func (s *FileAudioStore) Delete(_ context.Context, key string) error {
	path, err := s.path(key)
	if err != nil {
		return err
	}
	err = os.Remove(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
