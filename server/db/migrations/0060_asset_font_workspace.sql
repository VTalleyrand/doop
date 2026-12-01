ALTER TABLE "assets" ADD COLUMN IF NOT EXISTS "workspace_id" text;--> statement-breakpoint
-- Backfill font files already in a workspace library. Only an asset with no
-- canvas whose every font row names the same workspace gets one (a personal
-- font, or a file in two libraries, stays null); a recorded value is kept.
UPDATE "assets" SET "workspace_id" = owned."workspace_id"
FROM (
  SELECT "asset_id", min("workspace_id") AS "workspace_id"
  FROM "fonts"
  GROUP BY "asset_id"
  HAVING count(*) = count("workspace_id") AND count(DISTINCT "workspace_id") = 1
) AS owned
WHERE "assets"."id" = owned."asset_id"
  AND "assets"."canvas_id" IS NULL
  AND "assets"."workspace_id" IS NULL;
