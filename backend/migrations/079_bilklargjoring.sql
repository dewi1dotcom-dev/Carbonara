-- "Nybilklargjøring" → "Bilklargjøring" (0.80.11, the user's choice: "not all cars are new, so it's a more fitting
-- name"). The texts in the code are changed directly; this changes the stored names that came from earlier migrations
-- (016: the PDI list item, 053: the job type's Norwegian name). A name someone already changed by hand is left alone.
UPDATE pdi_lists SET label = 'Bilklargjøring' WHERE kind = 'item' AND label = 'Nybilklargjøring';

UPDATE job_types SET name_no = 'Bilklargjøring' WHERE name_no = 'Nybilklargjøring';

-- Open PDI orders that list the item use the new name too (done / cancelled orders keep what they were).
UPDATE pdi_orders o
   SET items = (SELECT coalesce(jsonb_agg(
                    CASE WHEN i ->> 'label' = 'Nybilklargjøring' THEN jsonb_set(i, '{label}', '"Bilklargjøring"')
                         ELSE i END), '[]'::jsonb)
                  FROM jsonb_array_elements(o.items) AS i)
 WHERE o.status NOT IN ('done', 'cancelled')
   AND o.items @> '[{"label": "Nybilklargjøring"}]'::jsonb;

-- Open work orders whose tasks came from such an item ("Nybilklargjøring: …").
UPDATE work_orders w
   SET tasks = (SELECT coalesce(jsonb_agg(
                    CASE WHEN t ->> 'text' LIKE 'Nybilklargjøring%'
                         THEN jsonb_set(t, '{text}', to_jsonb('Bilklargjøring' || substr(t ->> 'text', 17)))
                         ELSE t END), '[]'::jsonb)
                  FROM jsonb_array_elements(w.tasks) AS t)
 WHERE w.status IN ('open', 'in_progress')
   AND jsonb_typeof(w.tasks) = 'array'
   AND EXISTS (SELECT 1 FROM jsonb_array_elements(w.tasks) t WHERE t ->> 'text' LIKE 'Nybilklargjøring%');
