CREATE TABLE IF NOT EXISTS buddy_conversations (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES buddy_accounts(id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL CHECK (state IN ('active', 'deleted')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (id, owner_id)
);

CREATE INDEX IF NOT EXISTS buddy_conversations_owner_active_idx
    ON buddy_conversations (owner_id, updated_at DESC) WHERE state = 'active';

CREATE TABLE IF NOT EXISTS buddy_messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    sequence BIGINT NOT NULL CHECK (sequence > 0),
    role TEXT NOT NULL CHECK (role IN ('user', 'buddy')),
    text TEXT NOT NULL,
    audio_object_key TEXT,
    audio_content_type TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (conversation_id, sequence),
    UNIQUE (id, conversation_id),
    UNIQUE (id, conversation_id, owner_id),
    FOREIGN KEY (conversation_id, owner_id) REFERENCES buddy_conversations(id, owner_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS buddy_messages_conversation_order_idx
    ON buddy_messages (conversation_id, sequence);

CREATE TABLE IF NOT EXISTS buddy_audio_cleanup_queue (
    object_key TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_error TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS buddy_memory_settings (
    owner_id TEXT PRIMARY KEY REFERENCES buddy_accounts(id) ON DELETE CASCADE,
    memory_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS buddy_memory_facts (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES buddy_accounts(id) ON DELETE CASCADE,
    value TEXT NOT NULL,
    source_quote TEXT NOT NULL,
    source_text TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS buddy_memory_facts_owner_idx
    ON buddy_memory_facts (owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS buddy_review_snapshots (
    conversation_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    review_json JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (conversation_id, owner_id) REFERENCES buddy_conversations(id, owner_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS buddy_review_findings (
    conversation_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    finding_id TEXT NOT NULL,
    category TEXT NOT NULL CHECK (category IN ('grammar', 'tense_consistency', 'vocabulary', 'coherence', 'other')),
    source_message_id TEXT NOT NULL,
    quote TEXT NOT NULL,
    PRIMARY KEY (conversation_id, finding_id),
    FOREIGN KEY (conversation_id, owner_id) REFERENCES buddy_conversations(id, owner_id) ON DELETE CASCADE,
    FOREIGN KEY (source_message_id, conversation_id, owner_id) REFERENCES buddy_messages(id, conversation_id, owner_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS buddy_review_findings_owner_category_idx
    ON buddy_review_findings (owner_id, category, conversation_id);
