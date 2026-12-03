-- Arrival inspection (0.85.0, the user's request): "items that should be checked if received" as lists admins add to
-- and remove from (Settings → Arrival inspection), one for factory-new cars and one for used cars, tread depth of the summer and winter tyres, and the fuel / charge
-- level in steps (below 20 %, 40 %, 60 %, 80 %, full; the column stays a percentage).
CREATE TABLE inspection_items (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    condition  text        NOT NULL CHECK (condition IN ('new', 'used')),   -- the list it is on
    label_en   text        NOT NULL CHECK (length(label_en) BETWEEN 1 AND 80),
    label_no   text        NOT NULL CHECK (length(label_no) BETWEEN 1 AND 80),
    sort       integer     NOT NULL DEFAULT 0,
    active     boolean     NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- Generic examples (admins change them).
INSERT INTO inspection_items (condition, label_en, label_no, sort) VALUES
    ('new', 'Keys (both)', 'Nøkler (begge)', 1),
    ('new', 'Owner''s manual', 'Instruksjonsbok', 2),
    ('new', 'Charging cable', 'Ladekabel', 3),
    ('new', 'Tyre repair kit', 'Dekkreparasjonssett', 4),
    ('new', 'Floor mats', 'Gulvmatter', 5),
    ('used', 'Spare key', 'Reservenøkkel', 1),
    ('used', 'Service book', 'Servicehefte', 2),
    ('used', 'Owner''s manual', 'Instruksjonsbok', 3),
    ('used', 'Charging cable', 'Ladekabel', 4),
    ('used', 'Locking wheel nut key', 'Låsebolt-nøkkel', 5),
    ('used', 'Floor mats', 'Gulvmatter', 6),
    ('used', 'Spare wheel / repair kit', 'Reservehjul / reparasjonssett', 7),
    ('used', 'Extra set of wheels', 'Ekstra hjulsett', 8);

-- The answers per inspection: {"<item id>": {"received": true|false, "en": …, "no": …}}; the labels are copied, so a
-- renamed or removed item doesn't change an inspection already done.
ALTER TABLE inspections
    ADD COLUMN items_received  jsonb        NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN tread_summer_mm numeric(3,1) CHECK (tread_summer_mm BETWEEN 0 AND 20),
    ADD COLUMN tread_winter_mm numeric(3,1) CHECK (tread_winter_mm BETWEEN 0 AND 20);
