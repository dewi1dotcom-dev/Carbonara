-- HSE chemical register: data sheets from a supplier's EHS customer portal (0.70.0, the user's request: "scan a product
-- to find its datablad and add it to Carbonara … activates when adding the link as a source"; routers/hms_portal.py).
-- portal_* = the portal document the product's data sheet came from; newer_* = a newer one the portal has (found by the
-- check button or the worker's monthly check), until someone takes it.
ALTER TABLE hms_chemicals
    ADD COLUMN portal_file        text,          -- the portal's file name of the data sheet in use
    ADD COLUMN portal_valid_on    date,          -- the portal's "valid from" date of it
    ADD COLUMN portal_checked_at  timestamptz,
    ADD COLUMN portal_error       text,
    ADD COLUMN newer_file         text,
    ADD COLUMN newer_url          text,
    ADD COLUMN newer_valid_on     date;
