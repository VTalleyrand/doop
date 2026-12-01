import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { afterAll, expect, it } from 'vitest'
import { FONT_WORKSPACE_FIX_MARK } from '../server/fontWorkspaceBackfill.ts'

/* Migration 0061 records when the font workspace fix (0060) was applied, and
   only when 0060 runs in the same boot: drizzle's own row for 0060 holds the
   time it was generated, so an earlier application's time is unknown. */
const MIGRATIONS = 'server/db/migrations'
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-marks-'))

afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }))

/** the migrations folder as it was before the tag after `lastTag` existed */
function migrationsThrough(lastTag: string): string {
  const dir = path.join(scratch, lastTag)
  fs.cpSync(MIGRATIONS, dir, { recursive: true })
  const journalPath = path.join(dir, 'meta', '_journal.json')
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] }
  const last = journal.entries.findIndex((e) => e.tag === lastTag)
  expect(last).toBeGreaterThan(0)
  journal.entries = journal.entries.slice(0, last + 1)
  fs.writeFileSync(journalPath, JSON.stringify(journal))
  return dir
}

async function marks(pg: PGlite) {
  return (
    await pg.query<{ name: string; applied_at: string }>('SELECT name, applied_at FROM migration_marks ORDER BY name')
  ).rows.map((r) => ({ name: r.name, appliedAt: Number(r.applied_at) }))
}

it('records the time 0060 was applied when it runs with 0061', async () => {
  const pg = new PGlite()
  const before = Date.now()
  await migrate(drizzle(pg), { migrationsFolder: MIGRATIONS })
  const after = Date.now()
  const [mark, ...rest] = await marks(pg)
  expect(rest).toEqual([])
  expect(mark?.name).toBe(FONT_WORKSPACE_FIX_MARK)
  expect(mark?.appliedAt).toBeGreaterThanOrEqual(before)
  expect(mark?.appliedAt).toBeLessThanOrEqual(after)

  await migrate(drizzle(pg), { migrationsFolder: MIGRATIONS })
  expect(await marks(pg)).toEqual([mark])
  await pg.close()
})

it('records nothing for a database that applied 0060 at an earlier boot', async () => {
  const pg = new PGlite()
  await migrate(drizzle(pg), { migrationsFolder: migrationsThrough('0060_asset_font_workspace') })
  await migrate(drizzle(pg), { migrationsFolder: MIGRATIONS })
  expect(await marks(pg)).toEqual([])
  await pg.close()
})
