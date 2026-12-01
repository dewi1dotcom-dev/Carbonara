-- Diagnostic reports imported from a folder (0.79.0, the user's request: a brand's two PDF reports, read out before and
-- after a repair / programming, saved by the diagnostic programs in a folder Carbonara keeps checking; matched to the
-- work order by VIN and filed under the right requirement: before / after, one report type or the other).
-- Per brand set: the folder (a sub-folder of the server's diagnostics folder, DIAG_ROOT) and switched on / off;
-- import_since = only files newer than when it was switched on (old files in the folder are left alone).
ALTER TABLE doc_requirement_sets
    ADD COLUMN import_on         boolean NOT NULL DEFAULT false,
    ADD COLUMN import_folder     text CHECK (import_folder IS NULL OR length(import_folder) <= 200),
    ADD COLUMN import_since      timestamptz,
    ADD COLUMN import_checked_at timestamptz,
    ADD COLUMN import_error      text;

-- Per requirement: how its reports are recognised (words in the file's text or name, alternatives separated by commas;
-- data, never in code) and whether it is the report from before or after the work.
ALTER TABLE doc_requirement_items
    ADD COLUMN auto_match text CHECK (auto_match IS NULL OR length(auto_match) <= 200),
    ADD COLUMN stage      text CHECK (stage IN ('before', 'after'));

-- Every file the worker has looked at (the folder is only read: a file is known by name + size + time).
-- waiting = recognised but not on a work order yet (no VIN, no or several matching work orders): staff pick on
-- #/diag-reports. The PDF is copied into Carbonara's storage when it is recognised (file_key), so the folder can change.
CREATE TABLE diag_imports (
    id            bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    set_id        bigint      NOT NULL REFERENCES doc_requirement_sets (id) ON DELETE CASCADE,
    file_name     text        NOT NULL,
    size_bytes    bigint      NOT NULL,
    mtime         timestamptz NOT NULL,
    status        text        NOT NULL CHECK (status IN ('imported', 'waiting', 'discarded', 'ignored')),
    report        text,                      -- the recognised report type (the requirement's "recognise by" text)
    stage         text CHECK (stage IN ('before', 'after')),
    stage_from    text CHECK (stage_from IN ('name', 'order', 'staff')),
    vin           text,
    printed_at    timestamptz,
    read_by       text CHECK (read_by IN ('name', 'text', 'ocr')),
    file_key      text,
    work_order_id bigint      REFERENCES work_orders (id) ON DELETE SET NULL,
    file_id       bigint      REFERENCES work_order_files (id) ON DELETE SET NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    updated_by    bigint      REFERENCES staff (id),
    UNIQUE (set_id, file_name, size_bytes, mtime)
);
CREATE INDEX diag_imports_waiting ON diag_imports (status) WHERE status = 'waiting';
