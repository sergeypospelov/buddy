//go:build !e2e

package main

import "net/http"

func e2eAI() TurnAI { return nil }

func e2eAuthFromEnv() (*AuthService, bool) { return nil, false }

func registerE2EAuthRoutes(*http.ServeMux, OIDCClient) {}
