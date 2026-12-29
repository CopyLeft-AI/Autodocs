-- What an annotation is about: an error of the person, or its repair. Idempotent.
-- NULL is the normal case, and also every annotation made before this column.
ALTER TABLE annotations ADD COLUMN IF NOT EXISTS mark TEXT CHECK (mark IN ('error', 'repair'));
