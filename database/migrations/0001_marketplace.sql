CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$ BEGIN
    CREATE TYPE marketplace_role AS ENUM ('buyer', 'developer', 'reviewer', 'admin');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    CREATE TYPE marketplace_submission_status AS ENUM (
        'quarantined', 'scanning', 'rejected', 'awaiting_review', 'approved', 'published', 'revoked'
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS marketplace_users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email CITEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL CHECK (char_length(display_name) BETWEEN 2 AND 80),
    password_hash TEXT NOT NULL,
    role marketplace_role NOT NULL DEFAULT 'buyer',
    stripe_account_id TEXT UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    disabled_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS marketplace_submissions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    archive_id UUID NOT NULL UNIQUE,
    developer_id UUID NOT NULL REFERENCES marketplace_users(id),
    name TEXT NOT NULL,
    base_model TEXT NOT NULL,
    version TEXT NOT NULL,
    format TEXT NOT NULL CHECK (format IN ('gguf', 'safetensors', 'onnx')),
    license_evidence TEXT NOT NULL,
    storage_gb NUMERIC(10, 2) NOT NULL CHECK (storage_gb > 0),
    ram_gb NUMERIC(10, 2) NOT NULL CHECK (ram_gb >= 0.25),
    price_cents INTEGER NOT NULL CHECK (price_cents BETWEEN 0 AND 1000000),
    blob_pathname TEXT NOT NULL UNIQUE,
    blob_url TEXT NOT NULL,
    content_key_envelope TEXT NOT NULL,
    status marketplace_submission_status NOT NULL DEFAULT 'quarantined',
    scan_report JSONB,
    reviewer_id UUID REFERENCES marketplace_users(id),
    reviewed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS marketplace_models (
    slug TEXT PRIMARY KEY CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
    submission_id UUID NOT NULL UNIQUE REFERENCES marketplace_submissions(id),
    blob_pathname TEXT NOT NULL UNIQUE,
    content_key_envelope TEXT NOT NULL,
    manifest_signature TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('published', 'revoked')),
    published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revoked_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS marketplace_checkout_sessions (
    stripe_session_id TEXT PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES marketplace_users(id),
    model_slug TEXT NOT NULL,
    amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
    status TEXT NOT NULL CHECK (status IN ('open', 'paid', 'expired', 'refunded')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS marketplace_entitlements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES marketplace_users(id),
    model_slug TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('free', 'stripe', 'admin')),
    external_reference TEXT,
    status TEXT NOT NULL CHECK (status IN ('active', 'revoked', 'refunded')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, model_slug)
);

CREATE TABLE IF NOT EXISTS marketplace_devices (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES marketplace_users(id),
    public_key_pem TEXT NOT NULL,
    public_key_fingerprint TEXT NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revoked_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS marketplace_grants (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES marketplace_users(id),
    model_slug TEXT NOT NULL,
    device_id UUID NOT NULL REFERENCES marketplace_devices(id),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS marketplace_audit_log (
    id BIGSERIAL PRIMARY KEY,
    actor_id UUID REFERENCES marketplace_users(id),
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS marketplace_submissions_status_idx ON marketplace_submissions(status, created_at);
CREATE INDEX IF NOT EXISTS marketplace_entitlements_user_idx ON marketplace_entitlements(user_id, status);
CREATE INDEX IF NOT EXISTS marketplace_grants_device_idx ON marketplace_grants(device_id, expires_at);

REVOKE UPDATE (developer_id, blob_pathname, blob_url, content_key_envelope) ON marketplace_submissions FROM PUBLIC;
