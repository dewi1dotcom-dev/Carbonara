-- HSE / HMS (helse, miljø og sikkerhet) module (0.68.0, the user's request: a module for health, environment and
-- safety based on Norwegian law, switched on under System → Modules). The duties depend on the number of employees
-- (internkontrollforskriften § 5, arbeidsmiljøloven §§ 2 A-3, 3-5, 6-1, 7-1; routers/hms.py REQUIREMENTS).

-- One row: the company's HSE facts. The number of employees is typed in (Carbonara users are not the same as
-- employees). editor_ids = people besides admins who may edit HSE and handle deviation reports.
CREATE TABLE hms_profile (
    id                   int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    employees            int CHECK (employees BETWEEN 0 AND 100000),
    amu_demanded         boolean NOT NULL DEFAULT false,   -- 10–29 employees: a party has demanded an AMU (§ 7-1)
    bht_required         boolean NOT NULL DEFAULT false,   -- the industry must have an occupational health service
    employer_training_on date,                             -- the employer's HSE training (§ 3-5)
    last_review_on       date,                             -- the yearly review of the HSE work (ikf. § 5 nr. 8)
    review_note          text,
    editor_ids           int[] NOT NULL DEFAULT '{}',
    updated_at           timestamptz NOT NULL DEFAULT now(),
    updated_by           int REFERENCES staff(id)
);
INSERT INTO hms_profile (id) VALUES (1);

-- Roles: safety representatives, AMU members, the HSE manager, the occupational health service … A person from the
-- staff list, or a name (e.g. the health service provider). until_on = the end of the period (a safety
-- representative is elected for two years).
CREATE TABLE hms_roles (
    id             serial PRIMARY KEY,
    kind           text NOT NULL CHECK (kind IN ('verneombud', 'hovedverneombud', 'amu', 'hms_manager', 'bht', 'other')),
    staff_id       int REFERENCES staff(id),
    name           text,
    area           text,             -- the safety area (verneområde) or what the role covers
    from_on        date,
    until_on       date,
    training_on    date,             -- the safety representative's / AMU member's training (§ 6-5, § 7-4)
    note           text,
    created_at     timestamptz NOT NULL DEFAULT now(),
    created_by     int REFERENCES staff(id),
    CHECK (staff_id IS NOT NULL OR name IS NOT NULL)
);

-- Written documents: HSE goals, whistleblowing routine, the signed agreement on another arrangement than a safety
-- representative (under 5 employees), routines and other. A text and / or a file (stored like car documents).
CREATE TABLE hms_documents (
    id             serial PRIMARY KEY,
    kind           text NOT NULL CHECK (kind IN ('goals', 'whistleblowing', 'other_arrangement', 'routine', 'other')),
    title          text NOT NULL,
    body           text,
    file_key       text,
    original_ext   text,
    original_name  text,
    mime_type      text,
    size_bytes     int,
    valid_from     date,
    created_at     timestamptz NOT NULL DEFAULT now(),
    created_by     int REFERENCES staff(id),
    updated_at     timestamptz,
    updated_by     int REFERENCES staff(id),
    deleted_at     timestamptz,
    deleted_by     int REFERENCES staff(id)
);

-- Deviation reports (avvik): injuries, near misses, hazards, environment. Anyone reports; the reporter sees their
-- own, editors see all and handle them (cause, measure, responsible, deadline, closed).
CREATE TABLE hms_deviations (
    id               serial PRIMARY KEY,
    number           int NOT NULL UNIQUE,
    kind             text NOT NULL CHECK (kind IN ('injury', 'near_miss', 'hazard', 'environment', 'other')),
    occurred_at      timestamptz,
    place            text,
    description      text NOT NULL,
    immediate_action text,
    file_key         text,
    original_ext     text,
    original_name    text,
    mime_type        text,
    size_bytes       int,
    reported_by      int REFERENCES staff(id),
    reported_at      timestamptz NOT NULL DEFAULT now(),
    status           text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'in_progress', 'closed')),
    severity         text CHECK (severity IN ('low', 'medium', 'high')),
    cause            text,
    measure          text,
    responsible_id   int REFERENCES staff(id),
    deadline_on      date,
    closed_at        timestamptz,
    closed_by        int REFERENCES staff(id),
    closing_note     text,
    updated_at       timestamptz
);
CREATE INDEX hms_deviations_open_idx ON hms_deviations (status) WHERE status <> 'closed';

-- Risk assessment with its action plan: one row per hazard in an area / job. Risk = likelihood × consequence (1–5
-- each), before and (optionally) after the measures. A measure with a responsible person and a deadline is a line of
-- the action plan until it is marked done. reviewed_on = last time the row was looked at (yearly review).
CREATE TABLE hms_risks (
    id                 serial PRIMARY KEY,
    area               text NOT NULL,
    hazard             text NOT NULL,
    likelihood         int NOT NULL CHECK (likelihood BETWEEN 1 AND 5),
    consequence        int NOT NULL CHECK (consequence BETWEEN 1 AND 5),
    existing_measures  text,
    measure            text,
    responsible_id     int REFERENCES staff(id),
    deadline_on        date,
    measure_done_at    timestamptz,
    measure_done_by    int REFERENCES staff(id),
    likelihood_after   int CHECK (likelihood_after BETWEEN 1 AND 5),
    consequence_after  int CHECK (consequence_after BETWEEN 1 AND 5),
    reviewed_on        date NOT NULL DEFAULT CURRENT_DATE,
    created_at         timestamptz NOT NULL DEFAULT now(),
    created_by         int REFERENCES staff(id),
    updated_at         timestamptz,
    updated_by         int REFERENCES staff(id),
    deleted_at         timestamptz,
    deleted_by         int REFERENCES staff(id)
);

-- History of changes (ids and field names only; deviation texts can describe an injury, so they are never logged).
CREATE TABLE hms_events (
    id          bigserial PRIMARY KEY,
    kind        text NOT NULL,
    target      text NOT NULL,      -- 'profile' / 'role' / 'document' / 'deviation' / 'risk'
    target_id   int,
    staff_id    int REFERENCES staff(id),
    data        jsonb,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hms_events_target_idx ON hms_events (target, target_id);
