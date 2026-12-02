-- Diagnostic reports renamed when filed (0.80.0, the user's request: one program puts the VIN in the file name, the
-- other always names its report the same; filed reports get "<reg. no.> <report> før|etter <ddmmyy> <VIN>.pdf", on the
-- work order and in the folder, so staff can simply save into the folder).
-- new_name     = the name it should get (set when filed, by the worker or by staff on #/diag-reports)
-- original_name = the name it had in the folder before the worker renamed it (file_name then holds the new name, so
--                 the file is still known by name + size + time and never taken twice)
ALTER TABLE diag_imports
    ADD COLUMN new_name      text CHECK (new_name IS NULL OR length(new_name) <= 200),
    ADD COLUMN original_name text,
    ADD COLUMN renamed_at    timestamptz;
