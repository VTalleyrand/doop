import { beforeAll, expect, it, vi } from 'vitest'
import type { drizzle as pgliteDrizzle } from 'drizzle-orm/pglite'
import { asc } from 'drizzle-orm'
import { db } from '../server/db/index.ts'
import * as t from '../server/db/schema.ts'
import { backfillRemovedFontWorkspaces, FONT_WORKSPACE_RECORDED_SINCE } from '../server/fontWorkspaceBackfill.ts'

/* Font files removed from a library before the asset kept its workspace get
   the one workspace whose canvases' frames load them; anything less certain
   keeps none, and nothing recorded is ever overwritten. */
vi.mock('../server/db/index.ts', async () => {
  const { PGlite } = await import('@electric-sql/pglite')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(new PGlite(), { schema }) }
})

const BEFORE = FONT_WORKSPACE_RECORDED_SINCE - 1000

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
    asset('after-fix', { createdAt: FONT_WORKSPACE_RECORDED_SINCE + 1 }),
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

it('records the one workspace that uses a removed font, and nothing less certain', async () => {
  expect(await backfillRemovedFontWorkspaces(db)).toEqual({ assigned: 1, ambiguous: 2, unreferenced: 2 })
  expect(await workspaces()).toEqual({
    'a-and-b': null,
    'a-and-personal': null,
    'after-fix': null,
    'canvas-font': null,
    dangling: null,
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
