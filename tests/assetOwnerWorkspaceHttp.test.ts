import { afterAll, beforeAll, expect, it } from 'vitest'
import type { Canvas } from '../shared/types'
import type { CustomFont } from '../shared/fonts.ts'
import { doopWorkspaceIdFor } from '../zaboka/workspaceScope.ts'
import { Client, startServer, type Server } from './harness.ts'
import { woff2 } from './fontFiles.ts'

/* GET /api/assets/:id/owner for files stored without a canvas: a library font
   names its library's workspace, a profile photo the one workspace its owner
   shares with the caller (the request's Zaboka scope when it names one).
   Everything else, and everything the caller may not see, is the missing 404. */

let server: Server
let owner: Client
let mate: Client
let stranger: Client
let workspaceA: string

const idOf = (url: string) => /\/a\/([^.]+)\./.exec(url)![1]!
const ownerOf = (client: Client, assetId: string, headers: Record<string, string> = {}) =>
  client.req(`/api/assets/${assetId}/owner`, { headers })

function uploadFont(client: Client, family: string, workspace?: string) {
  return client.req(`/api/fonts${workspace ? `?workspace=${workspace}` : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(`${family}.woff2`) },
    body: new Uint8Array(woff2({ family })),
  })
}

function png(seed: number): Uint8Array<ArrayBuffer> {
  const bytes = Buffer.alloc(64, seed)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return new Uint8Array(bytes)
}

async function uploadAvatar(client: Client, seed: number): Promise<string> {
  const res = await client.req('/api/me/avatar', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: png(seed),
  })
  expect(res.status).toBe(200)
  return idOf(((await res.json()) as { image: string }).image)
}

async function expectMissing(client: Client, assetId: string, headers: Record<string, string> = {}) {
  const hidden = await ownerOf(client, assetId, headers)
  const missing = await ownerOf(client, 'no-such-asset', headers)
  expect(hidden.status).toBe(404)
  expect(await hidden.json()).toEqual(await missing.json())
}

beforeAll(async () => {
  server = await startServer({ ZABOKA_WORKSPACES: 'true' })
  owner = await new Client(server).signUp('asset-owner@test.dev', 'Asset Owner')
  mate = await new Client(server).signUp('asset-mate@test.dev', 'Asset Mate')
  stranger = await new Client(server).signUp('asset-stranger@test.dev', 'Asset Stranger')
  workspaceA = (await (await owner.post('/api/workspaces', { name: 'Alpha' })).json()).id
  expect((await owner.post(`/api/workspaces/${workspaceA}/members`, { email: 'asset-mate@test.dev' })).status).toBe(200)
}, 70_000)

afterAll(() => server?.stop())

it('answers a canvas asset with its canvas, unchanged', async () => {
  const canvas: Canvas = await (await owner.post('/api/canvases', { name: 'Assets', workspaceId: workspaceA })).json()
  const uploaded = await owner.req(`/api/canvases/${canvas.id}/assets`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: png(1),
  })
  const assetId = idOf(((await uploaded.json()) as { url: string }).url)
  const res = await ownerOf(owner, assetId)
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ projectId: canvas.id })
})

it("names the workspace whose library holds a font, for that workspace's members only", async () => {
  const res = await uploadFont(owner, 'Alpha Sans', workspaceA)
  expect(res.status).toBe(200)
  const font: CustomFont = await res.json()
  const assetId = idOf(font.url)
  for (const member of [owner, mate]) {
    const answer = await ownerOf(member, assetId)
    expect(answer.status).toBe(200)
    expect(await answer.json()).toEqual({ workspaceId: workspaceA })
  }
  await expectMissing(stranger, assetId)
})

it("keeps naming a removed font's workspace, so frames there still load it", async () => {
  const font: CustomFont = await (await uploadFont(owner, 'Gone Sans', workspaceA)).json()
  const assetId = idOf(font.url)
  const file = new URL(font.url).pathname
  const canvas: Canvas = await (await owner.post('/api/canvases', { name: 'Uses it', workspaceId: workspaceA })).json()
  const html = `<html><head><style>@font-face{font-family:'Gone Sans';src:url('${font.url}')}</style></head><body style="font-family:'Gone Sans'">Hi</body></html>`
  expect((await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Hero', html })).status).toBe(200)

  expect((await owner.delete(`/api/fonts/${font.id}`)).status).toBe(200)
  const library: CustomFont[] = await (await owner.get(`/api/fonts?workspace=${workspaceA}`)).json()
  expect(library.some((f) => f.id === font.id)).toBe(false)

  for (const member of [owner, mate]) {
    const answer = await ownerOf(member, assetId)
    expect(answer.status).toBe(200)
    expect(await answer.json()).toEqual({ workspaceId: workspaceA })
    expect((await member.req(file)).status).toBe(200)
  }
  /* a caller from another workspace, or a request scoped to another Zaboka
     workspace, is refused as before */
  const workspaceB = (await (await stranger.post('/api/workspaces', { name: 'Bravo B' })).json()).id
  expect(workspaceB).not.toBe(workspaceA)
  await expectMissing(stranger, assetId)
  await expectMissing(mate, assetId, { 'x-zaboka-workspace': 'zw-elsewhere' })
})

it('answers a personal font, which no workspace holds, with 404', async () => {
  const font: CustomFont = await (await uploadFont(owner, 'Own Sans')).json()
  await expectMissing(owner, idOf(font.url))
})

it("names the one workspace a profile photo's owner shares with the caller", async () => {
  const replaced = await uploadAvatar(owner, 2)
  const photo = await uploadAvatar(owner, 3)
  for (const member of [owner, mate]) {
    const answer = await ownerOf(member, photo)
    expect(answer.status).toBe(200)
    expect(await answer.json()).toEqual({ workspaceId: workspaceA })
  }
  await expectMissing(stranger, photo)
  /* a photo the owner replaced is no one's face any more */
  await expectMissing(owner, replaced)

  /* with a second workspace the owner shares only with themself, the owner's
     own lookup can no longer tell which is meant; the mate's still can */
  await owner.post('/api/workspaces', { name: 'Bravo' })
  await expectMissing(owner, photo)
  expect(await (await ownerOf(mate, photo)).json()).toEqual({ workspaceId: workspaceA })
})

it('holds a canvas-less asset to the Zaboka scope the request names', async () => {
  const zaboka = { 'x-zaboka-workspace': 'zw-assets' }
  const scoped = doopWorkspaceIdFor('zw-assets')
  /* the first scoped request makes the owner a member of the scope's workspace */
  expect((await owner.req('/api/canvases', { headers: zaboka })).status).toBe(200)
  const photo = await uploadAvatar(owner, 4)
  const answer = await ownerOf(owner, photo, zaboka)
  expect(answer.status).toBe(200)
  expect(await answer.json()).toEqual({ workspaceId: scoped })

  const font: CustomFont = await (await uploadFont(owner, 'Alpha Serif', workspaceA)).json()
  await expectMissing(owner, idOf(font.url), zaboka)
  expect(await (await ownerOf(owner, idOf(font.url))).json()).toEqual({ workspaceId: workspaceA })
})

it('answers an unknown id with 404', async () => {
  expect((await ownerOf(owner, 'no-such-asset')).status).toBe(404)
})
