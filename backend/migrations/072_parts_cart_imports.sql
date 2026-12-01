-- Parts from a web shop's cart (0.76.0): Carbonara Sidekick reads the cart page the person has open (part number,
-- name, quantity, price ex VAT and the car's reg. no. / VIN shown on the page) and sends it here. With exactly one
-- open work order for that car the parts go straight onto it; otherwise the import waits here until someone picks
-- the work order on #/parts-import/<id>. No personal data (parts and a car only); deleted after 14 days.
CREATE TABLE parts_cart_imports (
    id                  bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    shop                text,                      -- the shop's address (host), as Sidekick saw it
    registration_number text,
    vin                 text,
    lines               jsonb       NOT NULL,      -- [{part_number, name, quantity, unit_price, deposit}]
    created_at          timestamptz NOT NULL DEFAULT now(),
    created_by          bigint      REFERENCES staff (id) ON DELETE SET NULL,
    applied_at          timestamptz,
    work_order_id       bigint      REFERENCES work_orders (id) ON DELETE SET NULL
);
CREATE INDEX parts_cart_imports_created ON parts_cart_imports (created_at);
