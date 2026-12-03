-- #132 cutover (decisions 2026-12-03): the summary e-mail reports each HOTL action (route 'act')
-- once. Set when a summary that listed the action was sent; a failed send leaves it null, so the
-- action is carried into the next e-mail. Shadow and digest rows are never reported.
ALTER TABLE verdict_actions ADD COLUMN reported_at TEXT;
