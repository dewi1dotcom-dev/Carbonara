-- What each team's planner shows (0.81.0, the user's request: "select what work order types are visible to which
-- group, including the PDI prep that's created when a PDI is booked"). Stored as what is hidden, so a new job type
-- shows on every planner until someone hides it. Hidden jobs still count in the booked hours.
ALTER TABLE teams
    ADD COLUMN planner_hidden_types bigint[] NOT NULL DEFAULT '{}',   -- job type ids not drawn on this team's planner
    ADD COLUMN planner_hide_untyped boolean  NOT NULL DEFAULT false,  -- work orders without a job type
    ADD COLUMN planner_hide_pdi_prep boolean NOT NULL DEFAULT false;  -- "PDI Prep" (Not planned + on the lines)
