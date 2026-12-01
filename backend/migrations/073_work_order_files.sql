-- Photos and documents on a work order (0.77.0, the user's request). Pictures are stored like inspection photos
-- (photostore: original + 1600 px + 400 px JPEG, so iPhone HEIC shows too); other files as uploaded under
-- PHOTO_DIR/workorders/yyyy/mm/. The file name and note are only shown on the work order, never logged.
CREATE TABLE work_order_files (
    id            bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    work_order_id bigint      NOT NULL REFERENCES work_orders (id) ON DELETE CASCADE,
    file_key      text        NOT NULL,
    original_ext  text        NOT NULL,
    original_name text,
    mime_type     text        NOT NULL,
    size_bytes    integer     NOT NULL,
    is_image      boolean     NOT NULL DEFAULT false,
    note          text        CHECK (note IS NULL OR length(note) <= 300),
    created_at    timestamptz NOT NULL DEFAULT now(),
    created_by    bigint      REFERENCES staff (id)
);
CREATE INDEX work_order_files_wo ON work_order_files (work_order_id, created_at);
