-- Persist model requests for the annotation inference inspector.
-- Prompts and reasoning may contain sensitive terminal content.
-- Access MUST be checked against terminal_session_access by the API.
--
-- Model 0 uses zero-based chunk_index.
-- Model 1 uses zero-based event_index (the original ML event.idx).
-- Retries share request_group_id and receive distinct attempt_no values.
-- Missing reasoning or usage fields remain NULL, never invented.

CREATE TABLE IF NOT EXISTS inference_traces (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    terminal_session_id UUID NOT NULL
        REFERENCES terminal_sessions(id) ON DELETE CASCADE,

    job_id UUID
        REFERENCES terminal_session_jobs(id) ON DELETE SET NULL,

    request_group_id UUID NOT NULL DEFAULT gen_random_uuid(),
    attempt_no INTEGER NOT NULL DEFAULT 1
        CHECK (attempt_no > 0),

    model_step TEXT NOT NULL
        CHECK (model_step IN ('boundaries', 'annotate')),

    chunk_index INTEGER CHECK (chunk_index >= 0),
    event_index INTEGER CHECK (event_index >= 0),

    model_backend TEXT NOT NULL,
    model_name TEXT NOT NULL,

    status TEXT NOT NULL DEFAULT 'started'
        CHECK (status IN (
            'started', 'completed', 'failed', 'cancelled'
        )),

    -- The exact user-message content sent to the model.
    prompt_text TEXT NOT NULL,

    -- Provider-supplied output; NULL means not available.
    reasoning_text TEXT,
    answer_text TEXT,

    prompt_tokens INTEGER CHECK (prompt_tokens >= 0),
    reasoning_tokens INTEGER CHECK (reasoning_tokens >= 0),
    completion_tokens INTEGER CHECK (completion_tokens >= 0),
    total_tokens INTEGER CHECK (total_tokens >= 0),

    finish_reason TEXT,
    thinking_enabled BOOLEAN NOT NULL DEFAULT FALSE,

    -- Effective request parameters, including budgets and sampling.
    request_settings JSONB NOT NULL DEFAULT '{}'::jsonb
        CHECK (jsonb_typeof(request_settings) = 'object'),

    -- Original provider usage counters, where available.
    response_usage JSONB,

    error_text TEXT,

    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ,

    CONSTRAINT inference_traces_step_index_check CHECK (
        (
            model_step = 'boundaries'
            AND chunk_index IS NOT NULL
            AND event_index IS NULL
        )
        OR
        (
            model_step = 'annotate'
            AND event_index IS NOT NULL
            AND chunk_index IS NULL
        )
    ),

    CONSTRAINT inference_traces_time_check CHECK (
        finished_at IS NULL OR finished_at >= started_at
    ),

    -- Required for session-scoped foreign keys below.
    UNIQUE (id, terminal_session_id)
);

CREATE INDEX IF NOT EXISTS inference_traces_session_idx
    ON inference_traces (
        terminal_session_id, started_at DESC, id
    );

CREATE INDEX IF NOT EXISTS inference_traces_job_idx
    ON inference_traces (job_id, started_at, id)
    WHERE job_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS inference_traces_model0_idx
    ON inference_traces (
        terminal_session_id, chunk_index, started_at
    )
    WHERE model_step = 'boundaries';

CREATE INDEX IF NOT EXISTS inference_traces_model1_idx
    ON inference_traces (
        terminal_session_id, event_index, started_at
    )
    WHERE model_step = 'annotate';

CREATE INDEX IF NOT EXISTS inference_traces_attempts_idx
    ON inference_traces (request_group_id, attempt_no);


-- Annotations already have UUID primary keys.
-- This composite uniqueness enables cross-session-safe references.
CREATE UNIQUE INDEX IF NOT EXISTS annotations_id_session_unique_idx
    ON annotations (id, terminal_session_id);


-- An annotation may link to multiple traces, including retries.
-- Deleting an annotation removes its links, not its trace history.
CREATE TABLE IF NOT EXISTS annotation_inference_links (
    annotation_id UUID NOT NULL,
    terminal_session_id UUID NOT NULL,
    trace_id UUID NOT NULL,

    link_role TEXT NOT NULL CHECK (
        link_role IN ('model1_annotation', 'model0_boundary')
    ),

    PRIMARY KEY (annotation_id, trace_id, link_role),

    FOREIGN KEY (annotation_id, terminal_session_id)
        REFERENCES annotations(id, terminal_session_id)
        ON DELETE CASCADE,

    FOREIGN KEY (trace_id, terminal_session_id)
        REFERENCES inference_traces(id, terminal_session_id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS annotation_inference_links_trace_idx
    ON annotation_inference_links (trace_id);

CREATE INDEX IF NOT EXISTS annotation_inference_links_session_idx
    ON annotation_inference_links (
        terminal_session_id, annotation_id
    );

-- Retain the original ML event index and job association.
-- Legacy, human and imported annotations can leave both fields NULL.
ALTER TABLE annotations
    ADD COLUMN IF NOT EXISTS ai_event_index INTEGER
        CHECK (ai_event_index >= 0);

ALTER TABLE annotations
    ADD COLUMN IF NOT EXISTS ai_job_id UUID
        REFERENCES terminal_session_jobs(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS annotations_ai_job_event_idx
    ON annotations (ai_job_id, ai_event_index)
    WHERE ai_job_id IS NOT NULL;

-- Original SHA-256 of the private ML-side JSON file.
-- NULL remains permitted for historical/manual test traces.
ALTER TABLE inference_traces
    ADD COLUMN IF NOT EXISTS source_sha256 TEXT
    CHECK (source_sha256 ~ '^[0-9a-f]{64}$');

-- A complete transfer is acknowledged only in the same transaction
-- that imports its final page. NULL means incomplete/retryable.
ALTER TABLE terminal_session_jobs
    ADD COLUMN IF NOT EXISTS trace_imported_at TIMESTAMPTZ;

ALTER TABLE terminal_session_jobs
    ADD COLUMN IF NOT EXISTS trace_imported_count INTEGER
    NOT NULL DEFAULT 0
    CHECK (trace_imported_count >= 0);
