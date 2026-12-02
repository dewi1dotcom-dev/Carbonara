-- Internal notes on work orders (0.80.4, the user's request: "add a text input for internal notes on the work order").
-- Staff only: never on the invoice, the printed work order, the kiosk or notifications, and never logged (the history
-- only says it changed). Editable on any status, also after invoicing.
ALTER TABLE work_orders
    ADD COLUMN internal_note text CHECK (internal_note IS NULL OR length(internal_note) <= 5000);