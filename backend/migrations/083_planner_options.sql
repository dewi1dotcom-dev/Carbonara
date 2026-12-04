-- The planner's Options per team, set by admins and kept on the server (0.86.9, the user's rule: "planner options should
-- be set by admins for each team and is remembered"). Before, the legend items shown above the board and "Show Saturday
-- and Sunday" were kept per browser.
ALTER TABLE teams
    ADD COLUMN planner_legend        text[],                         -- legend keys always visible (NULL = the job types)
    ADD COLUMN planner_show_weekends boolean NOT NULL DEFAULT true;  -- Saturday and Sunday on the board
