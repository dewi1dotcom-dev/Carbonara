-- The preparation of a booked PDI on a planner (0.74.0, the user's request: "when a PDI is booked, make it possible to
-- add the preparation to the Planner for all teams"). A planner booking tied to the PDI order (one per order); it has
-- no booking type (shown as "Prepare for PDI") and goes with the order.
ALTER TABLE planner_bookings ADD COLUMN pdi_order_id bigint REFERENCES pdi_orders (id) ON DELETE CASCADE;
CREATE UNIQUE INDEX planner_bookings_pdi_idx ON planner_bookings (pdi_order_id) WHERE pdi_order_id IS NOT NULL;
