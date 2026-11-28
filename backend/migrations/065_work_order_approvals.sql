-- Customer approval of work orders (0.67.0, the user's request: "some customers need to sign that they accept work is
-- started with an estimated price to be paid, and also if warranty work turns out not to be warranty … sent to the
-- kiosk so a signature can be taken … or downloaded as a signable document that is returned and uploaded … all work
-- orders that are warranty or recall should have this as a requirement").

-- Job types whose work orders always need the customer's approval, with the warranty text (warranty, recalls).
ALTER TABLE job_types ADD COLUMN warranty boolean NOT NULL DEFAULT false;
UPDATE job_types SET warranty = true WHERE name IN ('Warranty', 'Recall / campaign');

-- Per work order: approval asked for by hand (any job type), the estimated price shown to the customer (kr inc VAT),
-- and a request to the delivery kiosk ("sign on the tablet now").
ALTER TABLE work_orders
    ADD COLUMN approval_required     boolean NOT NULL DEFAULT false,
    ADD COLUMN price_estimate        numeric(12,2) CHECK (price_estimate >= 0),
    ADD COLUMN approval_requested_at timestamptz,
    ADD COLUMN approval_requested_by bigint REFERENCES staff (id);

-- The customer's approval: signed on the kiosk (name + signature picture) or a signed document uploaded by staff.
-- The text and the estimate are kept as they were shown / printed.
CREATE TABLE work_order_approvals (
    id             bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    work_order_id  bigint      NOT NULL REFERENCES work_orders (id) ON DELETE CASCADE,
    method         text        NOT NULL CHECK (method IN ('kiosk', 'upload')),
    text           text,
    price_estimate numeric(12,2),
    warranty       boolean     NOT NULL DEFAULT false,
    signer_name    text,
    signature_key  text,                    -- kiosk: the signature picture (PNG)
    file_key       text,                    -- upload: the signed document as uploaded
    file_ext       text,
    file_name      text,
    mime_type      text,
    kiosk_id       bigint      REFERENCES kiosk_devices (id) ON DELETE SET NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    created_by     bigint      REFERENCES staff (id)
);
CREATE INDEX work_order_approvals_wo ON work_order_approvals (work_order_id);
