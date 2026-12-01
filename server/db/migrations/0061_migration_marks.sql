CREATE TABLE "migration_marks" (
	"name" text PRIMARY KEY NOT NULL,
	"applied_at" bigint NOT NULL
);
--> statement-breakpoint
-- When the font workspace fix (0060) went live here, which the startup
-- backfill (server/fontWorkspaceBackfill.ts) uses as its cutoff. drizzle runs
-- every pending migration in one transaction and stores 0060's row with its
-- journal time, so only a 0060 row written by this same transaction (its xmin)
-- says the fix is being applied now. A database that applied 0060 at an
-- earlier boot gets no mark: when it ran is unknown, and the backfill then
-- assigns nothing rather than guess.
INSERT INTO "migration_marks" ("name", "applied_at")
SELECT '0060_asset_font_workspace', floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint
WHERE EXISTS (
  SELECT 1 FROM "drizzle"."__drizzle_migrations" m
  WHERE m."created_at" = 1796120980203
    AND m."xmin"::text = (txid_current() % 4294967296)::text
)
ON CONFLICT ("name") DO NOTHING;
