import { beforeAll, expect, it, vi } from 'vitest'
import type { drizzle as pgliteDrizzle } from 'drizzle-orm/pglite'
import { asc, eq } from 'drizzle-orm'
import { db } from '../server/db/index.ts'
import * as t from '../server/db/schema.ts'
import { backfillRemovedFontWorkspaces, FONT_WORKSPACE_FIX_MARK } from '../server/fontWorkspaceBackfill.ts'

/* Font files removed from a library before the asset kept its workspace get
   the one workspace whose canvases' frames load them; anything less certain
   keeps none, and nothing recorded is ever overwritten. */
vi.mock('../server/db/index.ts', async () => {
  const { PGlite } = await import('@electric-sql/pglite')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(new PGlite(), { schema }) }
})

/** migration 0060's journal `when`: when the fix was generated, not applied */
const GENERATED = 1796120980203
/** when the fix was applied on this database, a day later */
const APPLIED = GENERATED + 86_400_000
const BEFORE = GENERATED - 1000

function asset(id: string, extra: Partial<typeof t.assets.$inferInsert> = {}): typeof t.assets.$inferInsert {
  return { id, mime: 'font/woff2', ext: 'woff2', size: 1, uploadedBy: 'Ana', createdAt: BEFORE, ...extra }
}

function canvas(id: string, workspaceId: string | null): typeof t.canvases.$inferInsert {
  return { id, name: id, workspaceId, createdAt: 1, updatedAt: 1 }
}

function frame(id: string, canvasId: string): typeof t.frames.$inferInsert {
  return {
    id,
    canvasId,
    name: id,
    x: 0,
    y: 0,
    width: 1,
    height: 1,
    html: '',
    createdAt: 1,
    updatedAt: 1,
    updatedBy: 'Ana',
  }
}

beforeAll(async () => {
  const { migrate } = await import('drizzle-orm/pglite/migrator')
  await migrate(db as unknown as ReturnType<typeof pgliteDrizzle>, { migrationsFolder: 'server/db/migrations' })
  await db
    .update(t.migrationMarks)
    .set({ appliedAt: APPLIED })
    .where(eq(t.migrationMarks.name, FONT_WORKSPACE_FIX_MARK))
  await db
    .insert(t.canvases)
    .values([canvas('a1', 'wsA'), canvas('a2', 'wsA'), canvas('b1', 'wsB'), canvas('p1', null)])
  await db
    .insert(t.frames)
    .values([frame('fa1', 'a1'), frame('fa2', 'a2'), frame('fb1', 'b1'), frame('fp1', 'p1'), frame('orphan', 'gone')])
  await db.insert(t.assets).values([
    asset('only-a'), // two canvases, both in A
    asset('a-and-b'),
    asset('a-and-personal'),
    asset('unused'),
    asset('dangling'), // its only frame's canvas is gone
    asset('recorded', { workspaceId: 'wsB' }), // used in A, but B is recorded
    asset('live-personal'), // still in a personal library
    asset('generated-not-applied', { createdAt: GENERATED + 1000 }), // removed before the fix ran here
    asset('after-fix', { createdAt: APPLIED + 1 }),
    asset('canvas-font', { canvasId: 'a1' }),
    asset('image', { mime: 'image/png', ext: 'png' }),
  ])
  await db.insert(t.fonts).values({
    id: 'f1',
    workspaceId: null,
    ownerId: 'u1',
    family: 'Own',
    weight: '400',
    style: 'normal',
    format: 'woff2',
    assetId: 'live-personal',
    ext: 'woff2',
    fileName: 'Own.woff2',
    size: 1,
    uploadedBy: 'Ana',
    createdAt: 1,
  })
  const refs = {
    'only-a': ['fa1', 'fa2'],
    'a-and-b': ['fa1', 'fb1'],
    'a-and-personal': ['fa1', 'fp1'],
    dangling: ['orphan'],
    recorded: ['fa1'],
    'live-personal': ['fa1'],
    'generated-not-applied': ['fa2'],
    'after-fix': ['fa1'],
    'canvas-font': ['fa1'],
    image: ['fa1'],
  }
  await db
    .insert(t.assetRefs)
    .values(Object.entries(refs).flatMap(([assetId, frameIds]) => frameIds.map((frameId) => ({ assetId, frameId }))))
})

const workspaces = async () =>
  Object.fromEntries(
    (await db.select({ id: t.assets.id, ws: t.assets.workspaceId }).from(t.assets).orderBy(asc(t.assets.id))).map(
      (r) => [r.id, r.ws],
    ),
  )

it('assigns nothing while the time the fix was applied is unknown', async () => {
  const before = await workspaces()
  await db.delete(t.migrationMarks).where(eq(t.migrationMarks.name, FONT_WORKSPACE_FIX_MARK))
  try {
    expect(await backfillRemovedFontWorkspaces(db)).toEqual({ assigned: 0, ambiguous: 0, unreferenced: 0 })
    expect(await workspaces()).toEqual(before)
  } finally {
    await db.insert(t.migrationMarks).values({ name: FONT_WORKSPACE_FIX_MARK, appliedAt: APPLIED })
  }
})

it('records the one workspace that uses a removed font, and nothing less certain', async () => {
  expect(await backfillRemovedFontWorkspaces(db)).toEqual({ assigned: 2, ambiguous: 2, unreferenced: 2 })
  expect(await workspaces()).toEqual({
    'a-and-b': null,
    'a-and-personal': null,
    'after-fix': null,
    'canvas-font': null,
    dangling: null,
    'generated-not-applied': 'wsA',
    image: null,
    'live-personal': null,
    'only-a': 'wsA',
    recorded: 'wsB',
    unused: null,
  })
})

it('changes nothing when run again', async () => {
  const before = await workspaces()
  expect(await backfillRemovedFontWorkspaces(db)).toEqual({ assigned: 0, ambiguous: 2, unreferenced: 2 })
  expect(await workspaces()).toEqual(before)
})
