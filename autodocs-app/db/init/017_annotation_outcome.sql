-- Whether what an annotation describes worked. Idempotent.
-- 'unclear' means that somebody looked and the recording does not show it; NULL that nobody said anything.
ALTER TABLE annotations ADD COLUMN IF NOT EXISTS outcome TEXT CHECK (outcome IN ('success', 'failure', 'unclear'));
