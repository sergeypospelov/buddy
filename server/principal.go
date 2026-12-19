package main

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"unicode"
)

var errInvalidPrincipal = errors.New("invalid verified principal")

type Principal struct {
	AccountID string
}

type PrincipalAuthenticator interface {
	AuthenticatePrincipal(*http.Request) (Principal, error)
}

type principalContextKey struct{}

func verifiedPrincipalFromRequest(r *http.Request) (Principal, bool) {
	principal, ok := r.Context().Value(principalContextKey{}).(Principal)
	return principal, ok && validPrincipal(principal)
}

func withVerifiedPrincipal(r *http.Request, principal Principal) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), principalContextKey{}, principal))
}

func authenticatedPrincipalHandler(authenticator PrincipalAuthenticator, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if authenticator == nil {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		principal, err := authenticator.AuthenticatePrincipal(r)
		if err != nil || !validPrincipal(principal) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, withVerifiedPrincipal(r, principal))
	})
}

// Optional identity keeps the existing guest voice endpoint available while
// allowing a valid same-origin session to receive its owner's memory context.
func optionalPrincipalHandler(authenticator PrincipalAuthenticator, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if authenticator != nil {
			if principal, err := authenticator.AuthenticatePrincipal(r); err == nil && validPrincipal(principal) {
				r = withVerifiedPrincipal(r, principal)
			}
		}
		next.ServeHTTP(w, r)
	})
}

func validPrincipal(principal Principal) bool {
	accountID := strings.TrimSpace(principal.AccountID)
	if accountID == "" || len(accountID) > 255 || accountID != principal.AccountID {
		return false
	}
	for _, char := range accountID {
		if unicode.IsControl(char) {
			return false
		}
	}
	return true
}
