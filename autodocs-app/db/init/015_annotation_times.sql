-- A terminal can stay open for months. INTEGER ends after 24 days in milliseconds. Idempotent.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'annotations'
      AND column_name IN ('start_ms', 'end_ms') AND data_type = 'integer'
  ) THEN
    ALTER TABLE annotations ALTER COLUMN start_ms TYPE BIGINT, ALTER COLUMN end_ms TYPE BIGINT;
  END IF;
END $$;
