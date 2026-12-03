-- Shared workshop places (0.82.0, the user's choice: "shared places is sensible"). A lift or a bay is one physical
-- thing whichever team books it, so places belong to the workshop as a whole and each team picks which of them are
-- lines on its planner (planner_places, like people added to a planner). A job on a place then shows on every planner
-- that has the place, so two teams can't book the same lift without seeing it.
CREATE TABLE planner_places (
    team_id  bigint  NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
    place_id bigint  NOT NULL REFERENCES workshop_places (id) ON DELETE CASCADE,
    sort     integer NOT NULL DEFAULT 0,
    PRIMARY KEY (team_id, place_id)
);
CREATE INDEX planner_places_place_idx ON planner_places (place_id);

-- Every place stays on the planner it was made on, in the same order.
INSERT INTO planner_places (team_id, place_id, sort)
SELECT team_id, id, sort FROM workshop_places WHERE deleted_at IS NULL;

-- workshop_places.team_id now only says which team added the place; deleting that team keeps the place.
ALTER TABLE workshop_places ALTER COLUMN team_id DROP NOT NULL;
ALTER TABLE workshop_places DROP CONSTRAINT workshop_places_team_id_fkey;
ALTER TABLE workshop_places ADD CONSTRAINT workshop_places_team_id_fkey
    FOREIGN KEY (team_id) REFERENCES teams (id) ON DELETE SET NULL;
