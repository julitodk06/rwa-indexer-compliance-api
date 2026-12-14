-- Institutional RWA Indexer & Compliance Store Schema (PostgreSQL 16)
-- Designed for idempotent event ingestion, cap-table reconciliation, and append-only auditability.

CREATE TABLE IF NOT EXISTS indexer_cursor (
    id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    last_indexed_block BIGINT NOT NULL,
    last_indexed_block_hash TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS offerings (
    asset_id TEXT PRIMARY KEY,
    token_address TEXT NOT NULL UNIQUE,
    admin_address TEXT NOT NULL,
    name TEXT NOT NULL,
    symbol TEXT NOT NULL,
    max_supply NUMERIC(78, 0) NOT NULL,
    min_accreditation SMALLINT NOT NULL,
    offering_document_uri TEXT NOT NULL,
    deployed_block BIGINT NOT NULL,
    deployed_tx_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS investors (
    wallet_address TEXT PRIMARY KEY,
    is_verified BOOLEAN NOT NULL DEFAULT FALSE,
    jurisdiction INTEGER NOT NULL DEFAULT 0,
    accreditation SMALLINT NOT NULL DEFAULT 0,
    expires_at BIGINT NOT NULL DEFAULT 0,
    identity_hash TEXT NOT NULL DEFAULT '',
    updated_block BIGINT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS token_balances (
    token_address TEXT NOT NULL,
    holder_address TEXT NOT NULL,
    balance NUMERIC(78, 0) NOT NULL DEFAULT 0,
    is_frozen BOOLEAN NOT NULL DEFAULT FALSE,
    updated_block BIGINT NOT NULL,
    PRIMARY KEY (token_address, holder_address)
);

CREATE INDEX IF NOT EXISTS idx_token_balances_token ON token_balances (token_address) WHERE balance > 0;

-- Append-only compliance & token lifecycle audit trail.
-- Unique (tx_hash, log_index) guarantees idempotent ingestion across retries.
CREATE TABLE IF NOT EXISTS audit_events (
    id BIGSERIAL PRIMARY KEY,
    block_number BIGINT NOT NULL,
    block_hash TEXT NOT NULL,
    tx_hash TEXT NOT NULL,
    log_index INTEGER NOT NULL,
    contract_address TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload JSONB NOT NULL,
    ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tx_hash, log_index)
);

CREATE INDEX IF NOT EXISTS idx_audit_events_block ON audit_events (block_number DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_type ON audit_events (event_type);
