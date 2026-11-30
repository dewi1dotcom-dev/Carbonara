-- Planner bookings that aren't work orders (0.73.0, the user's request: teams without work orders, e.g. sales, plan
-- everyday tasks, test drives with a car from stock and meetings on the planner).

-- Each team's own booking types (the user's choice: a separate list per team). Admin-entered data in both languages.
CREATE TABLE booking_types (
    id             bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    team_id        bigint      NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
    name           text        NOT NULL,
    name_no        text,
    color          text        NOT NULL DEFAULT '#B0BEC5',
    sort           integer     NOT NULL DEFAULT 0,
    active         boolean     NOT NULL DEFAULT true,
    needs_car      boolean     NOT NULL DEFAULT false,   -- a car from stock (Vehicles) is chosen
    needs_customer boolean     NOT NULL DEFAULT false,   -- the customer's name (+ phone) is asked
    test_drive     boolean     NOT NULL DEFAULT false,   -- a car + customer, double-booking warnings, "Start test drive"
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX booking_types_team_idx ON booking_types (team_id, sort);

-- A booking on a person's or a place's line, at its clock time (not laid out around breaks like a work order).
-- The customer's name and phone are wiped by the worker `trash_days` after the booking ends; the booking itself is
-- deleted a year after it ends.
CREATE TABLE planner_bookings (
    id             bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    team_id        bigint      NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
    type_id        bigint      REFERENCES booking_types (id) ON DELETE SET NULL,
    staff_id       bigint      REFERENCES staff (id) ON DELETE CASCADE,
    place_id       bigint      REFERENCES workshop_places (id) ON DELETE SET NULL,
    starts_at      timestamptz NOT NULL,
    minutes        integer     NOT NULL CHECK (minutes > 0 AND minutes <= 14400),
    title          text,
    note           text,
    vehicle_id     bigint      REFERENCES vehicles (id) ON DELETE SET NULL,
    customer_name  text,
    customer_phone text,
    customer_wiped_at timestamptz,
    test_drive_id  bigint      REFERENCES test_drives (id) ON DELETE SET NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    created_by     bigint      REFERENCES staff (id),
    updated_at     timestamptz,
    updated_by     bigint      REFERENCES staff (id)
);
CREATE INDEX planner_bookings_staff_idx ON planner_bookings (staff_id, starts_at);
CREATE INDEX planner_bookings_place_idx ON planner_bookings (place_id, starts_at);
CREATE INDEX planner_bookings_vehicle_idx ON planner_bookings (vehicle_id, starts_at);
