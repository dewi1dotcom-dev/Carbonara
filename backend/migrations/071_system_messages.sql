-- Today board messages written by Carbonara itself (0.75.0), e.g. "Carbonara Sidekick was updated".
-- system = what it is about ('sidekick:<version>'); the browser builds the text in the reader's
-- language from it, and body keeps the English text. created_by is NULL for these.
ALTER TABLE messages ADD COLUMN system text;
