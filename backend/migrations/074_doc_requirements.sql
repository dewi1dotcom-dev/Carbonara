-- Required documentation on warranty / recall work orders, per brand (0.78.0, the user's request: "images and documents
-- might be a requirement … what documentation is required in such work orders: images of the old part, new part,
-- repaired state, broken state … documents from diagnostic software … a per brand modular system that can be activated
-- one brand at a time by the system admin, so every brand can be customised to what the factory requires").
-- A set = one brand (make, matched without case / spaces / punctuation, the car's make starting with it) + the job types
-- it applies to; switched on and off on its own. Brand names are data, never code.
CREATE TABLE doc_requirement_sets (
    id           bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    make         text        NOT NULL CHECK (length(make) BETWEEN 1 AND 60),
    active       boolean     NOT NULL DEFAULT false,
    job_type_ids bigint[]    NOT NULL DEFAULT '{}',
    note         text        CHECK (note IS NULL OR length(note) <= 500),
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    updated_by   bigint      REFERENCES staff (id)
);
CREATE UNIQUE INDEX doc_requirement_sets_make ON doc_requirement_sets (lower(regexp_replace(make, '[^A-Za-z0-9]', '', 'g')));

-- What the factory wants: a photo or a document, required or optional, with the file types a document may be (empty =
-- any allowed type) and a hint. An item that files point to is switched off instead of deleted.
CREATE TABLE doc_requirement_items (
    id         bigint  GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    set_id     bigint  NOT NULL REFERENCES doc_requirement_sets (id) ON DELETE CASCADE,
    label      text    NOT NULL CHECK (length(label) BETWEEN 1 AND 100),
    label_no   text    CHECK (label_no IS NULL OR length(label_no) <= 100),
    kind       text    NOT NULL CHECK (kind IN ('photo', 'document')),
    required   boolean NOT NULL DEFAULT true,
    extensions text[]  NOT NULL DEFAULT '{}',
    hint       text    CHECK (hint IS NULL OR length(hint) <= 300),
    sort       integer NOT NULL DEFAULT 0,
    active     boolean NOT NULL DEFAULT true
);
CREATE INDEX doc_requirement_items_set ON doc_requirement_items (set_id, sort);

-- A work order file can be the documentation for one requirement.
ALTER TABLE work_order_files ADD COLUMN requirement_id bigint REFERENCES doc_requirement_items (id) ON DELETE SET NULL;
