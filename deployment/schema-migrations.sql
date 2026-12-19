-- Tracking table for version-independent database migrations.
-- Run as the autodocs database role.

CREATE TABLE public.schema_migrations (
    filename TEXT PRIMARY KEY,
    sha256 CHAR(64) NOT NULL
        CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    execution_method TEXT NOT NULL
        CHECK (execution_method IN ('baseline', 'executed')),
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
