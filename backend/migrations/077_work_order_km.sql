-- Mileage on work orders (0.80.3, the user's request: "mileage should be logged and also saved as car information on
-- the car's info card under customers"). km was already a work order field (0.50.0); now also when and by whom it was
-- entered, so the car's latest mileage and its history can be shown (customer register car page, the car page in
-- Vehicles). Existing values get the work order's last change as their time.
ALTER TABLE work_orders
    ADD COLUMN km_at timestamptz,
    ADD COLUMN km_by bigint REFERENCES staff (id);

UPDATE work_orders SET km_at = coalesce(done_at, updated_at, created_at) WHERE km IS NOT NULL;

CREATE INDEX work_orders_km_car ON work_orders (customer_car_id, km_at DESC) WHERE km IS NOT NULL;
