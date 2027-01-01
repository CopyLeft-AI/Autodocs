-- Read-only verification of the AutoDocs 001-006 baseline.
-- Run before registering an existing database.

DO $$
DECLARE
    name TEXT;
BEGIN
    FOREACH name IN ARRAY ARRAY[
        'users',
        'sessions',
        'terminal_sessions',
        'terminal_session_access',
        'terminal_session_jobs',
        'user_settings'
    ] LOOP
        IF to_regclass('public.' || name) IS NULL THEN
            RAISE EXCEPTION 'Baseline table missing: %', name;
        END IF;
    END LOOP;

    FOREACH name IN ARRAY ARRAY[
        'sessions_user_id_idx',
        'sessions_expires_at_idx',
        'terminal_session_access_session_idx',
        'terminal_session_access_user_owner_idx',
        'terminal_sessions_created_at_idx',
        'terminal_session_jobs_user_active_idx'
    ] LOOP
        IF to_regclass('public.' || name) IS NULL THEN
            RAISE EXCEPTION 'Baseline index missing: %', name;
        END IF;
    END LOOP;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'user_settings'
          AND column_name = 'remote_api_concurrency'
          AND data_type = 'integer'
          AND is_nullable = 'NO'
          AND column_default = '8'
    ) THEN
        RAISE EXCEPTION 'Baseline user_settings column mismatch';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.user_settings'::regclass
          AND conname = 'user_settings_remote_api_concurrency_check'
    ) THEN
        RAISE EXCEPTION 'Baseline concurrency constraint missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.terminal_session_jobs'::regclass
          AND conname = 'terminal_session_jobs_status_check'
          AND pg_get_constraintdef(oid) LIKE '%paused%'
          AND pg_get_constraintdef(oid) LIKE '%cancelled%'
    ) THEN
        RAISE EXCEPTION 'Baseline job status constraint mismatch';
    END IF;
END
$$;
