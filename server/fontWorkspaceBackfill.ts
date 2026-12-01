import { eq, sql } from 'drizzle-orm'
import type { Db } from './db/index.ts'
import { migrationMarks } from './db/schema.ts'

/**
 * Font files removed from a workspace library before the asset row kept its
 * workspace (migration 0060, server/fonts.ts) have no workspace recorded, so
 * the owner lookup (server/assetOwner.ts) cannot answer for frames that still
 * load them. This gives such a file the workspace of the canvases whose frames
 * reference it (asset_refs), when every one of them is in that one workspace.
 * A file referenced from two workspaces, or from a personal canvas, or from
 * nothing, keeps no workspace: the lookup then refuses it, as before.
 *
 * Only files that could be a removed library font are considered: a font file
 * stored without a canvas, before the fix was applied here, with no workspace recorded and no
 * row in any library (a live personal font is personal). A recorded value is
 * never overwritten, so running it again changes nothing.
 */

/** The `migration_marks` row (migration 0061) holding when migration 0060
 *  was applied on this database: from then on a workspace library upload
 *  records its workspace, so a font file stored later with none is personal
 *  and is never attributed to a workspace. No row (0060 ran at an earlier boot,
 *  before marks existed) means the time is unknown, and nothing is assigned. */
export const FONT_WORKSPACE_FIX_MARK = '0060_asset_font_workspace'

const FONT_EXTENSIONS = ['ttf', 'otf', 'woff', 'woff2']

export interface FontWorkspaceBackfill {
  assigned: number
  ambiguous: number
  unreferenced: number
}

interface Candidate {
  id: string
  /** frames referencing it, on canvases that still exist */
  refs: number
  /** how many of those frames are on a workspace canvas */
  inWorkspace: number
  workspaces: number
  workspace: string | null
}

async function fixAppliedAt(db: Db): Promise<number | null> {
  const marks = await db
    .select({ appliedAt: migrationMarks.appliedAt })
    .from(migrationMarks)
    .where(eq(migrationMarks.name, FONT_WORKSPACE_FIX_MARK))
  return marks[0]?.appliedAt ?? null
}

export async function backfillRemovedFontWorkspaces(db: Db): Promise<FontWorkspaceBackfill> {
  const result: FontWorkspaceBackfill = { assigned: 0, ambiguous: 0, unreferenced: 0 }
  const recordedSince = await fixAppliedAt(db)
  if (recordedSince === null) return result

  /* font files only, so the set is small; the joins read ids, never frame HTML */
  const candidates = await db.execute(sql`
    SELECT a.id,
           count(c.id)::int AS "refs",
           count(c.workspace_id)::int AS "inWorkspace",
           count(DISTINCT c.workspace_id)::int AS "workspaces",
           min(c.workspace_id) AS "workspace"
    FROM assets a
    LEFT JOIN asset_refs r ON r.asset_id = a.id
    LEFT JOIN frames f ON f.id = r.frame_id
    LEFT JOIN canvases c ON c.id = f.canvas_id
    WHERE a.workspace_id IS NULL
      AND a.canvas_id IS NULL
      AND a.ext IN (${sql.join(
        FONT_EXTENSIONS.map((ext) => sql`${ext}`),
        sql`, `,
      )})
      AND a.created_at < ${recordedSince}
      AND NOT EXISTS (SELECT 1 FROM fonts WHERE fonts.asset_id = a.id)
    GROUP BY a.id
  `)
  const rows = (candidates as unknown as { rows: Candidate[] }).rows

  const owned = new Map<string, string[]>()
  for (const row of rows) {
    if (row.refs === 0) result.unreferenced++
    else if (row.workspace && row.workspaces === 1 && row.inWorkspace === row.refs) {
      owned.set(row.workspace, [...(owned.get(row.workspace) ?? []), row.id])
    } else result.ambiguous++
  }
  for (const [workspace, ids] of owned) {
    const updated = await db.execute(sql`
      UPDATE assets SET workspace_id = ${workspace}
      WHERE workspace_id IS NULL AND id IN (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )})
      RETURNING id
    `)
    result.assigned += (updated as unknown as { rows: { id: string }[] }).rows.length
  }
  return result
}
