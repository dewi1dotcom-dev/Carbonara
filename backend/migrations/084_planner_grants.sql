-- Planner access for admins (0.88.0, the user's rule: "admins should only be able to select the planner they are members
-- of; a system admin should be able to change what planner each admin has access to"). An admin opens their own team's
-- planner, those they have a line on, and the teams listed here (set on the System page). System admins open every one.
ALTER TABLE staff
    ADD COLUMN planner_grant_ids bigint[] NOT NULL DEFAULT '{}';   -- extra team planners this admin may open
