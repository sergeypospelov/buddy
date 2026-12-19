package main

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

type principalAuthenticatorStub struct {
	principal Principal
	err       error
}

func (stub principalAuthenticatorStub) AuthenticatePrincipal(*http.Request) (Principal, error) {
	return stub.principal, stub.err
}

func TestPrincipalMiddlewareFailsClosedAndIgnoresCallerSuppliedOwner(t *testing.T) {
	called := false
	next := http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true })
	request := httptest.NewRequest(http.MethodGet, "/v1/private", nil)
	request.Header.Set("X-User-ID", "forged-owner")
	recorder := httptest.NewRecorder()
	authenticatedPrincipalHandler(nil, next).ServeHTTP(recorder, request)
	if recorder.Code != http.StatusUnauthorized || called {
		t.Fatalf("nil authenticator: status=%d next called=%t", recorder.Code, called)
	}
	for _, authenticator := range []PrincipalAuthenticator{
		principalAuthenticatorStub{err: errors.New("not authenticated")},
		principalAuthenticatorStub{principal: Principal{}},
		principalAuthenticatorStub{principal: Principal{AccountID: " forged "}},
	} {
		recorder = httptest.NewRecorder()
		authenticatedPrincipalHandler(authenticator, next).ServeHTTP(recorder, request)
		if recorder.Code != http.StatusUnauthorized || called {
			t.Fatalf("invalid principal: status=%d next called=%t", recorder.Code, called)
		}
	}
}

func TestPrincipalMiddlewarePassesOnlyAuthenticatedAccountContext(t *testing.T) {
	request := httptest.NewRequest(http.MethodGet, "/v1/private?user_id=query-owner", nil)
	request.Header.Set("X-User-ID", "header-owner")
	recorder := httptest.NewRecorder()
	var got Principal
	protected := http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		var ok bool
		got, ok = verifiedPrincipalFromRequest(r)
		if !ok {
			t.Error("verified principal missing from request context")
		}
	})
	authenticatedPrincipalHandler(principalAuthenticatorStub{principal: Principal{AccountID: "oidc-subject-123"}}, protected).ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK || got.AccountID != "oidc-subject-123" {
		t.Fatalf("status=%d principal=%+v", recorder.Code, got)
	}
}

func TestVerifiedPrincipalCannotBeReadFromHeadersOrMalformedContext(t *testing.T) {
	request := httptest.NewRequest(http.MethodGet, "/v1/private", nil)
	request.Header.Set("X-User-ID", "someone")
	if _, ok := verifiedPrincipalFromRequest(request); ok {
		t.Fatal("header populated a principal")
	}
	malformed := withVerifiedPrincipal(request, Principal{AccountID: "bad\nprincipal"})
	if _, ok := verifiedPrincipalFromRequest(malformed); ok {
		t.Fatal("malformed principal was accepted")
	}
}
