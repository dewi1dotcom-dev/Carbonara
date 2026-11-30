-- HSE: chemical register (stoffkartotek) (0.69.0, the user's request: "a chemical database … the sources where the
-- chemicals are bought … take images of the labels on the products (barcode or other product number) to identify them";
-- forskrift om utførelse av arbeid kap. 2 (stoffkartotek), § 31-1 ff. (exposure register for carcinogenic, mutagenic and
-- reprotoxic chemicals), produktkontrolloven § 3a (substitution); routers/hms_chemicals.py).

-- Where the chemicals are bought (suppliers' safety data sheet pages). url may hold {q} (replaced by a product number,
-- barcode or name when opened in the browser). Data, never supplier names in code.
CREATE TABLE hms_chem_sources (
    id          serial PRIMARY KEY,
    name        text NOT NULL,
    url         text,
    note        text,
    sort        int NOT NULL DEFAULT 0,
    active      boolean NOT NULL DEFAULT true,
    created_at  timestamptz NOT NULL DEFAULT now(),
    created_by  int REFERENCES staff(id)
);

-- One row per product in use. Hazard data (signal word, H statements, revision date, UFI) is typed or read from the
-- uploaded safety data sheet (PDF text). deleted_at = no longer in use (kept for the history).
CREATE TABLE hms_chemicals (
    id                 serial PRIMARY KEY,
    name               text NOT NULL,
    product_no         text,
    barcode            text,
    source_id          int REFERENCES hms_chem_sources(id),
    supplier           text,
    manufacturer       text,
    ufi                text,
    used_for           text,
    location           text,
    quantity           text,
    amount             numeric(12, 2),                 -- litres / kg stored (for the flammable totals)
    signal_word        text CHECK (signal_word IN ('danger', 'warning')),
    h_codes            text[] NOT NULL DEFAULT '{}',
    ppe                text,
    sds_file_key       text,
    sds_ext            text,
    sds_name           text,
    sds_mime           text,
    sds_size           int,
    sds_revised_on     date,
    sds_norwegian      boolean,
    sds_added_at       timestamptz,
    sds_url            text,
    label_file_key     text,
    label_ext          text,
    label_name         text,
    label_mime         text,
    label_size         int,
    risk_assessed_on   date,
    substitution_on    date,
    substitution_note  text,
    note               text,
    created_at         timestamptz NOT NULL DEFAULT now(),
    created_by         int REFERENCES staff(id),
    updated_at         timestamptz,
    updated_by         int REFERENCES staff(id),
    deleted_at         timestamptz,
    deleted_by         int REFERENCES staff(id)
);
CREATE INDEX hms_chemicals_barcode_idx ON hms_chemicals (barcode) WHERE deleted_at IS NULL;

-- Exposure register: who works with a carcinogenic / mutagenic / reprotoxic chemical, when and doing what. Kept at
-- least 60 years after the exposure ended (never deleted by Carbonara; an admin can remove a mistaken row).
CREATE TABLE hms_exposures (
    id           serial PRIMARY KEY,
    chemical_id  int NOT NULL REFERENCES hms_chemicals(id),
    staff_id     int REFERENCES staff(id),
    name         text,
    from_on      date,
    until_on     date,
    task         text,
    frequency    text,
    measures     text,
    created_at   timestamptz NOT NULL DEFAULT now(),
    created_by   int REFERENCES staff(id),
    CHECK (staff_id IS NOT NULL OR name IS NOT NULL)
);

-- When the register was last printed. Not used since 0.69.1: the regulation (§ 2-2) allows an electronic register
-- without a paper copy.
ALTER TABLE hms_profile ADD COLUMN chem_printed_on date;
