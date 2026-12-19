CREATE TABLE IF NOT EXISTS buddy_accounts (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL DEFAULT '',
    display_name TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS buddy_external_identities (
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    account_id TEXT NOT NULL REFERENCES buddy_accounts(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (issuer, subject),
    UNIQUE (account_id, issuer, subject)
);

CREATE INDEX IF NOT EXISTS buddy_external_identities_account_idx
    ON buddy_external_identities (account_id);

CREATE TABLE IF NOT EXISTS buddy_account_settings (
    account_id TEXT PRIMARY KEY REFERENCES buddy_accounts(id) ON DELETE CASCADE,
    response_difficulty TEXT NOT NULL DEFAULT 'simple'
        CHECK (response_difficulty IN ('simple', 'advanced')),
    conversation_partner TEXT NOT NULL DEFAULT 'teacher',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS buddy_auth_transactions (
    state_hash TEXT PRIMARY KEY,
    flow TEXT NOT NULL CHECK (flow IN ('web', 'electron')),
    nonce TEXT NOT NULL,
    code_verifier TEXT NOT NULL DEFAULT '',
    code_challenge TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS buddy_auth_transactions_expiry_idx
    ON buddy_auth_transactions (expires_at);

CREATE TABLE IF NOT EXISTS buddy_sessions (
    session_hash TEXT PRIMARY KEY,
    csrf_hash TEXT NOT NULL,
    account_id TEXT NOT NULL REFERENCES buddy_accounts(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS buddy_sessions_account_idx
    ON buddy_sessions (account_id);
CREATE INDEX IF NOT EXISTS buddy_sessions_expiry_idx
    ON buddy_sessions (expires_at);
