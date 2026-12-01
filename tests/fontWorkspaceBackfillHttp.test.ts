import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { Canvas } from '../shared/types'
import type { CustomFont } from '../shared/fonts.ts'
import { FONT_WORKSPACE_FIX_MARK } from '../server/fontWorkspaceBackfill.ts'
import { Client, startServer, type Server } from './harness.ts'
import { woff2 } from './fontFiles.ts'

/* A font removed from a workspace library before its asset kept the
   workspace: after a boot runs the backfill, the owner lookup answers the one
   workspace whose frames load it, still only to that workspace's members. */

const ENV = { ZABOKA_WORKSPACES: 'true' }
let server: Server
let owner: Client
let mate: Client
let stranger: Client
let workspaceA: string
let onlyA: string
let shared: string

const idOf = (url: string) => /\/a\/([^.]+)\./.exec(url)![1]!
const ownerOf = (client: Client, assetId: string) => client.req(`/api/assets/${assetId}/owner`)

async function removedFont(family: string): Promise<string> {
  const res = await owner.req(`/api/fonts?workspace=${workspaceA}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(`${family}.woff2`) },
    body: new Uint8Array(woff2({ family })),
  })
  const font: CustomFont = await res.json()
  expect((await owner.delete(`/api/fonts/${font.id}`)).status).toBe(200)
  return font.url
}

async function frameLoading(client: Client, workspaceId: string, urls: string[]) {
  const canvas: Canvas = await (await client.post('/api/canvases', { name: 'Uses fonts', workspaceId })).json()
  const faces = urls.map((url, i) => `@font-face{font-family:'F${i}';src:url('${url}')}`).join('')
  const html = `<html><head><style>${faces}</style></head><body>Hi</body></html>`
  expect((await client.post(`/api/canvases/${canvas.id}/frames`, { name: 'Hero', html })).status).toBe(200)
}

/** what a font removed before the fix looks like: no workspace, a row older
 *  than when the fix was applied on this database */
async function forgetWorkspaces(dataDir: string, ids: string[]) {
  const pg = new PGlite(path.join(dataDir, 'data', 'pg'))
  try {
    const mark = await pg.query<{ applied_at: string }>('SELECT applied_at FROM migration_marks WHERE name = $1', [
      FONT_WORKSPACE_FIX_MARK,
    ])
    const appliedAt = Number(mark.rows[0]?.applied_at)
    expect(appliedAt).toBeGreaterThan(0)
    await pg.query('UPDATE assets SET workspace_id = NULL, created_at = $1 WHERE id = ANY($2)', [appliedAt - 1000, ids])
  } finally {
    await pg.close()
  }
}

beforeAll(async () => {
  server = await startServer(ENV)
  owner = await new Client(server).signUp('backfill-owner@test.dev', 'Backfill Owner')
  mate = await new Client(server).signUp('backfill-mate@test.dev', 'Backfill Mate')
  stranger = await new Client(server).signUp('backfill-stranger@test.dev', 'Backfill Stranger')
  workspaceA = (await (await owner.post('/api/workspaces', { name: 'Alpha' })).json()).id
  expect((await owner.post(`/api/workspaces/${workspaceA}/members`, { email: 'backfill-mate@test.dev' })).status).toBe(
    200,
  )
  const workspaceB = (await (await stranger.post('/api/workspaces', { name: 'Bravo' })).json()).id

  const onlyAUrl = await removedFont('Only Alpha')
  const sharedUrl = await removedFont('Both Sans')
  onlyA = idOf(onlyAUrl)
  shared = idOf(sharedUrl)
  await frameLoading(owner, workspaceA, [onlyAUrl, sharedUrl])
  await frameLoading(stranger, workspaceB, [sharedUrl])

  const { dataDir, port } = server
  server.stop({ keepData: true })
  await server.stopped
  await forgetWorkspaces(dataDir, [onlyA, shared])
  server = await startServer({ ...ENV, PORT: String(port) }, dataDir)
}, 120_000)

afterAll(() => server?.stop())

it('names the workspace whose frames load a font removed before the fix, for its members only', async () => {
  await vi.waitFor(async () => expect((await ownerOf(owner, onlyA)).status).toBe(200), { timeout: 15_000 })
  for (const member of [owner, mate]) {
    expect(await (await ownerOf(member, onlyA)).json()).toEqual({ workspaceId: workspaceA })
  }
  expect((await ownerOf(stranger, onlyA)).status).toBe(404)
})

it('leaves a font loaded from two workspaces without an owner', async () => {
  await vi.waitFor(async () => expect((await ownerOf(owner, onlyA)).status).toBe(200), { timeout: 15_000 })
  for (const client of [owner, mate, stranger]) expect((await ownerOf(client, shared)).status).toBe(404)
})
