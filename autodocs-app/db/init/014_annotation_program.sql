-- The program that an annotation is about, as Model 0 or a person named it. Idempotent.
-- NULL: nobody said it, as in every annotation made before this column.
ALTER TABLE annotations ADD COLUMN IF NOT EXISTS program TEXT CHECK (char_length(program) BETWEEN 1 AND 40);
