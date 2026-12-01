import { spawn, spawnSync } from 'node:child_process'
import { createServer, type Server as HttpServer } from 'node:http'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Client, freePort, startServer, type Server } from './harness.ts'
import { startDoor, type Door } from './zabokaDoor.ts'
import { doopWorkspaceIdFor } from '../zaboka/workspaceScope.ts'
import { ttf } from './fontFiles.ts'
import type { CustomFont } from '../shared/fonts.ts'

/* Zaboka workspace scoping (zaboka/WORKSPACES.md): one Doop account, the one the door signs in as,
   works for several Zaboka workspaces. A request naming workspace B must not see, change, copy or
   join anything of workspace A, and must hear about A's canvases what it hears about a canvas that
   does not exist. */

const ROOT = path.resolve(import.meta.dirname, '..')
const A = 'ws_alpha'
const B = 'ws_bravo'
const scope = (id: string, name?: string): Record<string, string> => ({
  'x-zaboka-workspace': id,
  ...(name ? { 'x-zaboka-workspace-name': encodeURIComponent(name) } : {}),
})

let server: Server
let local: Client
let stranger: Client
let agentKey: string
let doorPort: number

type Canvas = { id: string; name: string; workspaceId?: string | null }

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T
}
const as = (client: Client, id: string | null) => ({
  get: (p: string) => client.req(p, { headers: id ? scope(id) : {} }),
  post: (p: string, body?: unknown) =>
    client.req(p, {
      method: 'POST',
      headers: id ? scope(id) : {},
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  patch: (p: string, body: unknown) =>
    client.req(p, { method: 'PATCH', headers: id ? scope(id) : {}, body: JSON.stringify(body) }),
  put: (p: string, body: unknown) =>
    client.req(p, { method: 'PUT', headers: id ? scope(id) : {}, body: JSON.stringify(body) }),
  delete: (p: string) => client.req(p, { method: 'DELETE', headers: id ? scope(id) : {} }),
})

/** How the room answers a join over a socket that names `id` (or none). */
function join(
  client: Client,
  id: string | null,
  canvasId: string,
  port = server.port,
): Promise<{ kind: 'init' } | { kind: 'closed'; code: number }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Cookie: client.header(), ...(id ? scope(id) : {}) }
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers })
    const timer = setTimeout(() => {
      ws.terminate()
      reject(new Error('ws join timed out'))
    }, 8000)
    ws.on('open', () =>
      ws.send(JSON.stringify({ type: 'join', canvasId, clientId: `t-${Math.random()}`, name: 't', kind: 'user' })),
    )
    ws.on('message', (data) => {
      if (JSON.parse(String(data)).type === 'init') {
        clearTimeout(timer)
        ws.close()
        resolve({ kind: 'init' })
      }
    })
    ws.on('close', (code) => {
      clearTimeout(timer)
      resolve({ kind: 'closed', code })
    })
    ws.on('error', () => {})
  })
}

async function mcpFor(url: URL, headers: Record<string, string>): Promise<McpClient> {
  const client = new McpClient({ name: 'zaboka-scope-test', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }))
  return client
}
type ToolResult = { isError?: boolean; content: { type: string; text?: string }[] }
const call = async (client: McpClient, name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as ToolResult
const textOf = (result: ToolResult) => result.content.map((part) => part.text ?? '').join('\n')
const listed = async (client: McpClient) =>
  (JSON.parse(textOf(await call(client, 'list_canvases'))) as { id: string }[]).map((c) => c.id)

beforeAll(async () => {
  doorPort = await freePort()
  server = await startServer({
    ZABOKA_WORKSPACES: 'true',
    RESIDENT_TASK_LIMIT: '10',
    TRUSTED_ORIGINS: `http://127.0.0.1:${doorPort}`,
  })
  local = await new Client(server).signUp('local@zaboka.test', 'Local')
  stranger = await new Client(server).signUp('stranger@zaboka.test', 'Stranger')
  agentKey = (await json<{ secret: string }>(await local.post('/api/agent-keys', { name: 'door' }))).secret
}, 60_000)

afterAll(() => server?.stop())

describe('a scoped request sees one workspace', () => {
  let inA: Canvas
  let copyInA: Canvas
  let personal: Canvas
  let inB: Canvas
  let frameInA: string

  beforeAll(async () => {
    personal = await json<Canvas>(await as(local, null).post('/api/canvases', { name: 'Personal' }))
    inA = await json<Canvas>(
      await local.req('/api/canvases', {
        method: 'POST',
        headers: scope(A, 'Alpha studio'),
        body: JSON.stringify({ name: 'Alpha', workspaceId: 'somewhere-else' }),
      }),
    )
    copyInA = await json<Canvas>(await as(local, A).post(`/api/canvases/${inA.id}/duplicate`))
    inB = await json<Canvas>(await as(local, B).post('/api/canvases', { name: 'Bravo' }))
    const frame = await as(local, A).post(`/api/canvases/${inA.id}/frames`, {
      name: 'Hero',
      html: '<h1>alpha</h1>',
      x: 0,
      y: 0,
      width: 400,
      height: 300,
    })
    expect(frame.status).toBe(200)
    frameInA = (await json<{ id: string }>(frame)).id
  })

  it('creates and duplicates inside the scope, whatever the body names', async () => {
    expect(inA.workspaceId).toMatch(/^zaboka-/)
    expect(copyInA.workspaceId).toBe(inA.workspaceId)
    expect(inB.workspaceId).toMatch(/^zaboka-/)
    expect(inB.workspaceId).not.toBe(inA.workspaceId)
    expect(personal.workspaceId ?? null).toBeNull()

    const answer = await as(local, A).get('/api/workspaces')
    expect(answer.headers.get('x-zaboka-workspace-scope')).toBe(inA.workspaceId)
    expect(await json<{ id: string; name: string }[]>(answer)).toEqual([
      expect.objectContaining({ id: inA.workspaceId, name: 'Alpha studio' }),
    ])
  })

  it('lists only the scope’s canvases', async () => {
    const ids = (c: Canvas[]) => c.map((one) => one.id).sort()
    expect(ids(await json<Canvas[]>(await as(local, A).get('/api/canvases')))).toEqual(ids([inA, copyInA]))
    expect(ids(await json<Canvas[]>(await as(local, B).get('/api/canvases')))).toEqual([inB.id])
  })

  it('resolves a task or feedback id only inside its workspace', async () => {
    const a = as(local, A)
    const b = as(local, B)
    const task = await json<{ id: string }>(await a.post(`/api/canvases/${inA.id}/cards`, { title: 'alpha hero' }))
    const fb = await json<{ id: string }>(await a.post(`/api/tasks/${task.id}/feedback`, { text: 'bolder' }))

    expect(await json(await a.get(`/api/tasks/${task.id}`))).toEqual({ id: task.id, canvasId: inA.id })
    expect(await json(await a.get(`/api/feedback/${fb.id}`))).toEqual({ id: fb.id, taskId: task.id, canvasId: inA.id })

    for (const [hiddenPath, missingPath] of [
      [`/api/tasks/${task.id}`, '/api/tasks/no-such-task'],
      [`/api/feedback/${fb.id}`, '/api/feedback/no-such-feedback'],
    ] as const) {
      const hidden = await b.get(hiddenPath)
      const missing = await b.get(missingPath)
      expect(hidden.status).toBe(404)
      expect(await hidden.json()).toEqual(await missing.json())
    }
  })

  it('answers another workspace’s canvas exactly as a missing one', async () => {
    const b = as(local, B)
    const sameAsMissing = async (make: (id: string) => Promise<Response>) => {
      const hidden = await make(inA.id)
      const missing = await make('no-such-canvas')
      expect(hidden.status).toBe(404)
      expect({ status: hidden.status, body: await hidden.json() }).toEqual({
        status: missing.status,
        body: await missing.json(),
      })
    }
    await sameAsMissing((id) => b.get(`/api/canvases/${id}`))
    await sameAsMissing((id) => b.patch(`/api/canvases/${id}`, { name: 'taken' }))
    await sameAsMissing((id) => b.post(`/api/canvases/${id}/duplicate`))
    await sameAsMissing((id) => b.post(`/api/canvases/${id}/frames`, { name: 'x', html: '<p>x</p>' }))
    await sameAsMissing((id) => b.post(`/api/canvases/${id}/comments`, { pageId: 'p', x: 1, y: 1, text: 'hi' }))
    await sameAsMissing((id) => b.get(`/api/canvases/${id}/export.pdf`))
    await sameAsMissing((id) => b.delete(`/api/canvases/${id}`))
    const frameMissing = await b.patch('/api/frames/no-such-frame', { name: 'x' })
    const frameHidden = await b.patch(`/api/frames/${frameInA}`, { name: 'taken' })
    expect(frameHidden.status).toBe(404)
    expect(await frameHidden.json()).toEqual(await frameMissing.json())
    expect((await b.get(`/api/frames/${frameInA}/versions`)).status).toBe(404)

    /* nothing changed in A */
    const alpha = await json<Canvas & { frames: { id: string; name: string }[] }>(
      await as(local, A).get(`/api/canvases/${inA.id}`),
    )
    expect(alpha.name).toBe('Alpha')
    expect(alpha.frames.find((f) => f.id === frameInA)?.name).toBe('Hero')
  })

  it('answers ids in a body or query from another workspace exactly as missing ones', async () => {
    const b = as(local, B)
    const pageB = `${inB.id}:page1`
    /* the answer for an id, with the id itself (echoed by some refusals) taken out */
    const answerFor = async (id: string, make: (id: string) => Promise<Response>) => {
      const res = await make(id)
      return { status: res.status, body: (await res.text()).replaceAll(id, '<id>') }
    }
    const sameAsMissing = async (hiddenId: string, missingId: string, make: (id: string) => Promise<Response>) => {
      const hidden = await answerFor(hiddenId, make)
      expect(hidden.status).toBeGreaterThanOrEqual(400)
      expect(hidden).toEqual(await answerFor(missingId, make))
    }
    const comment = await json<{ id: string }>(
      await b.post(`/api/canvases/${inB.id}/comments`, { pageId: pageB, x: 1, y: 1, text: 'here' }),
    )

    await sameAsMissing(frameInA, 'no-such-frame', (id) =>
      b.post(`/api/canvases/${inB.id}/references`, { frameId: id }),
    )
    await sameAsMissing(frameInA, 'no-such-frame', (id) =>
      b.put(`/api/canvases/${inB.id}/pages/${encodeURIComponent(pageB)}/flow-start`, { frameId: id }),
    )
    await sameAsMissing(frameInA, 'no-such-frame', (id) =>
      b.put(`/api/canvases/${inB.id}/stack`, { frames: [{ id, z: 1 }] }),
    )
    await sameAsMissing(frameInA, 'no-such-frame', (id) =>
      b.post(`/api/canvases/${inB.id}/components`, { name: 'Taken', frameId: id, element: 'h1' }),
    )
    await sameAsMissing(inA.id, 'no-such-canvas', (id) =>
      b.post(`/api/canvases/${inB.id}/components/import`, { sourceCanvasId: id, component: 'x' }),
    )
    await sameAsMissing(frameInA, 'no-such-frame', (id) =>
      b.patch(`/api/comments/${comment.id}/anchor`, { frameId: id, x: 1, y: 1 }),
    )
    await sameAsMissing(frameInA, 'no-such-frame', (id) => b.get(`/api/canvases/${inB.id}/export.pdf?frames=${id}`))
    await sameAsMissing(inA.id, 'no-such-canvas', (id) =>
      b.put('/api/live-activities/activity-1', { canvasId: id, token: 'a'.repeat(32), environment: 'sandbox' }),
    )

    /* the desktop runner's runs belong to the whole account, so a scope has none */
    for (const [path, body] of [
      ['/api/local-agent/poll', { deviceId: 'mac' }],
      ['/api/local-agent/finish/run-1', { deviceId: 'mac', success: true, text: '' }],
      ['/api/local-agent/stop', {}],
    ] as const) {
      const refused = await b.post(path, body)
      expect({ status: refused.status, body: await refused.json() }).toEqual({
        status: 404,
        body: { error: 'not found' },
      })
    }

    /* A's frame is untouched */
    const alpha = await json<{ frames: { id: string; name: string }[] }>(
      await as(local, A).get(`/api/canvases/${inA.id}`),
    )
    expect(alpha.frames.find((f) => f.id === frameInA)?.name).toBe('Hero')
  })

  it('keeps personal canvases and other workspaces out of every scope', async () => {
    expect((await as(local, A).get(`/api/canvases/${personal.id}`)).status).toBe(404)
    expect((await as(local, A).get(`/api/workspaces/${inB.workspaceId}`)).status).toBe(404)
    const move = await as(local, B).put(`/api/canvases/${inB.id}/workspace`, { workspaceId: inA.workspaceId })
    expect(move.status).toBe(400)
  })

  it('refuses to join another workspace’s room, as it refuses a missing canvas', async () => {
    expect(await join(local, A, inA.id)).toEqual({ kind: 'init' })
    expect(await join(local, B, inA.id)).toEqual({ kind: 'closed', code: 4404 })
    expect(await join(local, B, 'no-such-canvas')).toEqual({ kind: 'closed', code: 4404 })
    expect(await join(local, B, inB.id)).toEqual({ kind: 'init' })
  })

  it('holds MCP calls with the agent key to the scope', async () => {
    const mcp = (id: string) =>
      mcpFor(new URL('/mcp', server.base), { Authorization: `Bearer ${agentKey}`, ...scope(id) })
    const agentB = await mcp(B)
    const agentA = await mcp(A)
    try {
      expect((await listed(agentB)).sort()).toEqual([inB.id])
      expect((await listed(agentA)).sort()).toEqual([inA.id, copyInA.id].sort())

      const hidden = await call(agentB, 'get_canvas', { canvas_id: inA.id })
      const missing = await call(agentB, 'get_canvas', { canvas_id: 'no-such-canvas' })
      expect(hidden.isError).toBe(true)
      expect(textOf(hidden).replace(inA.id, 'ID')).toBe(textOf(missing).replace('no-such-canvas', 'ID'))
      expect((await call(agentB, 'update_canvas', { canvas_id: inA.id, name: 'taken' })).isError).toBe(true)
      expect((await call(agentB, 'create_frame', { canvas_id: inA.id, name: 'x', html: '<p>x</p>' })).isError).toBe(
        true,
      )
      expect((await call(agentB, 'set_frame_html', { frame_id: frameInA, html: '<p>x</p>' })).isError).toBe(true)
      expect((await call(agentA, 'get_canvas', { canvas_id: inA.id })).isError).toBeFalsy()

      const made = JSON.parse(
        textOf(await call(agentB, 'create_canvas', { name: 'Agent canvas', workspace_id: inA.workspaceId })),
      ) as { id: string }
      expect((await as(local, null).get(`/api/canvases/${made.id}`)).status).toBe(200)
      const madeCanvas = await json<Canvas>(await as(local, B).get(`/api/canvases/${made.id}`))
      expect(madeCanvas.workspaceId).toBe(inB.workspaceId)
    } finally {
      await agentA.close()
      await agentB.close()
    }
  })

  it('leaves an unscoped request as it was', async () => {
    const answer = await as(local, null).get('/api/canvases')
    expect(answer.headers.get('x-zaboka-workspace-scope')).toBeNull()
    const ids = (await json<Canvas[]>(answer)).map((c) => c.id)
    expect(ids).toEqual(expect.arrayContaining([personal.id, inA.id, inB.id]))
    expect((await as(local, null).get(`/api/canvases/${inA.id}`)).status).toBe(200)
    expect(await join(local, null, inA.id)).toEqual({ kind: 'init' })
    const agent = await mcpFor(new URL('/mcp', server.base), { Authorization: `Bearer ${agentKey}` })
    try {
      expect(await listed(agent)).toEqual(expect.arrayContaining([personal.id, inA.id, inB.id]))
    } finally {
      await agent.close()
    }
  })

  it('refuses a malformed scope rather than ignoring it', async () => {
    const bad = await local.req('/api/canvases', { headers: { 'x-zaboka-workspace': 'two words' } })
    expect(bad.status).toBe(400)
  })

  it('gives another account nothing of a workspace it is not in', async () => {
    expect((await as(stranger, A).get('/api/canvases')).status).toBe(404)
    expect((await as(stranger, A).get(`/api/canvases/${inA.id}`)).status).toBe(404)
    const made = await as(stranger, A).post('/api/canvases', { name: 'Intruder' })
    expect(made.status).toBe(404)
  })
})

describe('moving unfiled canvases into a scope', () => {
  it('moves every canvas in no workspace once, and nothing on a second run', async () => {
    const owner = await new Client(server).signUp('mover@zaboka.test', 'Mover')
    const one = await json<Canvas>(await as(owner, null).post('/api/canvases', { name: 'One' }))
    const two = await json<Canvas>(await as(owner, null).post('/api/canvases', { name: 'Two' }))
    /* sign-up gives a new account a canvas of its own too: every unfiled canvas moves */
    const unfiled = (await json<Canvas[]>(await as(owner, null).get('/api/canvases')))
      .filter((c) => !c.workspaceId)
      .map((c) => c.id)
      .sort()
    expect(unfiled).toEqual(expect.arrayContaining([one.id, two.id]))
    const scoped = (body: unknown) =>
      owner.req('/api/zaboka/assign-workspace', {
        method: 'POST',
        headers: scope('ws_mover', 'Personal'),
        body: JSON.stringify(body),
      })
    type Moved = { workspaceId: string; workspaceName: string; dryRun: boolean; moved: { id: string }[] }

    const dry = await json<Moved>(await scoped({ dryRun: true }))
    expect(dry.dryRun).toBe(true)
    expect(dry.moved.map((c) => c.id).sort()).toEqual(unfiled)
    expect((await json<Canvas[]>(await as(owner, 'ws_mover').get('/api/canvases'))).length).toBe(0)

    const done = await json<Moved>(await scoped({}))
    expect(done.workspaceName).toBe('Personal')
    expect(done.moved.map((c) => c.id).sort()).toEqual(unfiled)
    const inScope = await json<Canvas[]>(await as(owner, 'ws_mover').get('/api/canvases'))
    expect(inScope.map((c) => c.id).sort()).toEqual(unfiled)

    expect((await json<Moved>(await scoped({}))).moved).toEqual([])
    /* the canvases are still there for the account, unscoped */
    expect((await as(owner, null).get(`/api/canvases/${one.id}`)).status).toBe(200)
  })
})

describe('adopting an old workspace into a scope', () => {
  const TARGET = 'ws_adopt'
  const OTHER = 'ws_adopt_other'
  type Adopted = {
    from: string
    to: string
    dryRun: boolean
    moved: { canvases: number; fonts: number; assets: number; agents: number; agentOverrides: number }
  }
  const AGENT = {
    name: 'Critic',
    handle: 'critic',
    color: '#db2777',
    blurb: 'Reads the page as a stranger would',
    brief: 'You are the critic. Say what a first-time visitor would not understand on the page.',
  }
  let owner: Client
  let old: string
  let target: string
  let oldCanvas: Canvas
  let font: CustomFont

  const upload = (client: Client, workspace: string, headers: Record<string, string> = {}) =>
    client.req(`/api/fonts?workspace=${workspace}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'Brand.ttf', ...headers },
      body: new Uint8Array(ttf({ family: 'Brand Sans' })),
    })
  const adopt = (client: Client, body: unknown, id: string | null = TARGET) =>
    client.req('/api/zaboka/adopt-workspace', {
      method: 'POST',
      headers: id ? scope(id) : {},
      body: JSON.stringify(body),
    })

  beforeAll(async () => {
    owner = await new Client(server).signUp('adopter@zaboka.test', 'Adopter')
    old = (await json<{ id: string }>(await as(owner, null).post('/api/workspaces', { name: 'Old Design' }))).id
    oldCanvas = await json<Canvas>(await as(owner, null).post('/api/canvases', { name: 'Landing', workspaceId: old }))
    expect(oldCanvas.workspaceId).toBe(old)
    font = await json<CustomFont>(await upload(owner, old))
    expect((await as(owner, null).post(`/api/agents?workspace=${old}`, AGENT)).status).toBe(200)
    expect((await as(owner, null).patch(`/api/agents/builtin/ux?workspace=${old}`, { color: '#112233' })).status).toBe(
      200,
    )
    expect(
      (await as(owner, null).patch(`/api/agents/builtin/copy?workspace=${old}`, { color: '#445566' })).status,
    ).toBe(200)

    /* the scope already holds a canvas, a face, an agent and a change of the same names */
    const landing = await json<Canvas>(await as(owner, TARGET).post('/api/canvases', { name: 'Landing' }))
    target = landing.workspaceId!
    expect((await upload(owner, target, scope(TARGET))).status).toBe(200)
    expect((await as(owner, TARGET).post(`/api/agents?workspace=${target}`, AGENT)).status).toBe(200)
    expect(
      (await as(owner, TARGET).patch(`/api/agents/builtin/copy?workspace=${target}`, { color: '#778899' })).status,
    ).toBe(200)
  })

  it('needs a scope, a workspace of the same owner, and no other Zaboka workspace’s', async () => {
    expect((await adopt(owner, { from: old }, null)).status).toBe(400)
    expect((await adopt(owner, {})).status).toBe(400)
    expect((await adopt(owner, { from: 'nope' })).status).toBe(404)
    expect((await adopt(owner, { from: target })).status).toBe(404)
    /* someone else's workspace answers as a missing one */
    const theirs = (await json<{ id: string }>(await as(stranger, null).post('/api/workspaces', { name: 'Theirs' }))).id
    const refused = await adopt(owner, { from: theirs })
    expect(refused.status).toBe(404)
    expect(await refused.json()).toEqual(await json(await adopt(owner, { from: 'nope' })))
    /* another Zaboka workspace's scope is not an old workspace */
    const other = (await json<Canvas>(await as(owner, OTHER).post('/api/canvases', { name: 'Other' }))).workspaceId!
    expect((await adopt(owner, { from: other })).status).toBe(409)
  })

  it('counts on a dry run and changes nothing', async () => {
    const dry = await adopt(owner, { from: old, dryRun: true })
    expect(dry.status).toBe(200)
    expect(await json<Adopted>(dry)).toEqual({
      from: old,
      to: target,
      dryRun: true,
      moved: { canvases: 1, fonts: 1, assets: 1, agents: 1, agentOverrides: 1 },
    })
    expect((await as(owner, null).get(`/api/canvases/${oldCanvas.id}`)).status).toBe(200)
    expect((await json<CustomFont[]>(await as(owner, null).get(`/api/fonts?workspace=${old}`))).length).toBe(1)
  })

  it('moves everything, keeps both of a name, and archives the old workspace', async () => {
    const done = await json<Adopted>(await adopt(owner, { from: old }))
    expect(done).toEqual({
      from: old,
      to: target,
      dryRun: false,
      moved: { canvases: 1, fonts: 1, assets: 1, agents: 1, agentOverrides: 1 },
    })

    /* the canvas opens in the target scope, under a suffix, and in no other */
    const moved = await as(owner, TARGET).get(`/api/canvases/${oldCanvas.id}`)
    expect(moved.status).toBe(200)
    expect((await json<Canvas>(moved)).name).toBe('Landing (2)')
    expect((await as(owner, OTHER).get(`/api/canvases/${oldCanvas.id}`)).status).toBe(404)
    const listed = (await json<Canvas[]>(await as(owner, TARGET).get('/api/canvases'))).map((c) => c.name).sort()
    expect(listed).toEqual(['Landing', 'Landing (2)'])

    /* the font keeps its file (and so every frame loading it), under a family of its own */
    const fonts = await json<CustomFont[]>(await as(owner, TARGET).get(`/api/fonts?workspace=${target}`))
    const kept = fonts.find((f) => f.id === font.id)
    expect(kept?.url).toBe(font.url)
    expect(kept?.family).toBe('Brand Sans (2)')
    expect(fonts.map((f) => f.family).sort()).toEqual(['Brand Sans', 'Brand Sans (2)'])
    expect((await as(owner, OTHER).get(`/api/fonts?workspace=${target}`)).status).toBe(404)
    const assetId = font.url.split('/a/')[1]!.split('.')[0]!
    const assetOwner = await as(owner, TARGET).get(`/api/assets/${assetId}/owner`)
    expect(await assetOwner.json()).toEqual({ workspaceId: target })

    /* the agent is on the target's team beside the one of its name; the target's own change stands */
    const team = await json<{ id: string; name: string }[]>(
      await as(owner, TARGET).get(`/api/agents?workspace=${target}`),
    )
    expect(team.map((a) => `${a.id} ${a.name}`).sort()).toEqual(['critic Critic', 'critic2 Critic (2)'])
    const builtIns = await json<{ id: string; color: string }[]>(
      await as(owner, TARGET).get(`/api/agents/builtin?workspace=${target}`),
    )
    expect(builtIns.find((a) => a.id === 'ux')?.color).toBe('#112233')
    expect(builtIns.find((a) => a.id === 'copy')?.color).toBe('#778899')

    /* the old workspace is archived, not deleted: gone from every list, its canvas moved */
    const unscoped = await json<{ workspaces: { id: string }[] }>(await as(owner, null).get('/api/workspaces'))
    expect(unscoped.workspaces.map((w) => w.id)).toContain(target)
    expect(unscoped.workspaces.map((w) => w.id)).not.toContain(old)
    expect((await as(owner, null).get(`/api/canvases/${oldCanvas.id}`)).status).toBe(200)
  })

  it('finds nothing left on a second run', async () => {
    expect(await json<Adopted>(await adopt(owner, { from: old }))).toEqual({
      from: old,
      to: target,
      dryRun: false,
      moved: { canvases: 0, fonts: 0, assets: 0, agents: 0, agentOverrides: 0 },
    })
  })

  it('is stored: a restart finds everything where the move put it', async () => {
    server.stop({ keepData: true })
    server = await startServer(
      { ZABOKA_WORKSPACES: 'true', RESIDENT_TASK_LIMIT: '10', TRUSTED_ORIGINS: `http://127.0.0.1:${doorPort}` },
      server.dataDir,
    )
    const canvas = await as(owner, TARGET).get(`/api/canvases/${oldCanvas.id}`)
    expect((await json<Canvas>(canvas)).name).toBe('Landing (2)')
    const fonts = await json<CustomFont[]>(await as(owner, TARGET).get(`/api/fonts?workspace=${target}`))
    expect(fonts.find((f) => f.id === font.id)?.url).toBe(font.url)
    const team = await json<{ id: string }[]>(await as(owner, TARGET).get(`/api/agents?workspace=${target}`))
    expect(team.map((a) => a.id).sort()).toEqual(['critic', 'critic2'])
    const unscoped = await json<{ workspaces: { id: string }[] }>(await as(owner, null).get('/api/workspaces'))
    expect(unscoped.workspaces.map((w) => w.id)).not.toContain(old)
    expect((await json<Adopted>(await adopt(owner, { from: old }))).moved.canvases).toBe(0)
  }, 60_000)
})

describe('archiving a workspace', () => {
  type Archived = {
    workspaceId: string
    workspaceName: string
    dryRun: boolean
    archived: boolean
    changed: boolean
    canvases: { id: string; name: string }[]
  }
  const archive = (client: Client, id: string, action: 'archive' | 'unarchive', body: unknown = {}) =>
    as(client, id).post(`/api/zaboka/${action}-workspace`, body)

  it('hides the workspace and its canvases from everyone, keeps them, and brings them back', async () => {
    const owner = await new Client(server).signUp('archiver@zaboka.test', 'Archiver')
    const kept = await json<Canvas>(await as(owner, 'ws_archive').post('/api/canvases', { name: 'Kept' }))
    const workspaceId = kept.workspaceId!
    const frame = await as(owner, 'ws_archive').post(`/api/canvases/${kept.id}/frames`, {
      name: 'Hero',
      html: '<h1>kept</h1>',
      x: 0,
      y: 0,
      width: 200,
      height: 100,
    })
    const frameId = (await json<{ id: string }>(frame)).id

    const dry = await json<Archived>(await archive(owner, 'ws_archive', 'archive', { dryRun: true }))
    expect(dry).toMatchObject({ workspaceId, dryRun: true, archived: false, changed: true })
    expect(dry.canvases.map((c) => c.id)).toEqual([kept.id])
    expect((await as(owner, 'ws_archive').get(`/api/canvases/${kept.id}`)).status).toBe(200)

    const done = await json<Archived>(await archive(owner, 'ws_archive', 'archive'))
    expect(done).toMatchObject({ workspaceId, dryRun: false, archived: true, changed: true })
    /* a second run changes nothing */
    expect(await json<Archived>(await archive(owner, 'ws_archive', 'archive'))).toMatchObject({
      archived: true,
      changed: false,
    })

    /* scoped: refused as archived, not made again */
    const refused = await as(owner, 'ws_archive').get('/api/canvases')
    expect(refused.status).toBe(410)
    expect(refused.headers.get('x-zaboka-workspace-scope')).toBe(workspaceId)
    expect(await refused.json()).toMatchObject({ error: 'zaboka_workspace_archived' })
    expect((await as(owner, 'ws_archive').post('/api/canvases', { name: 'Again' })).status).toBe(410)
    const agent = await fetch(new URL('/mcp', server.base), {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer x', ...scope('ws_archive') },
      body: '{}',
    })
    expect(agent.status).toBe(410)

    /* unscoped or from another scope: gone, exactly as missing ones */
    const unscoped = as(owner, null)
    const missingCanvas = await unscoped.get('/api/canvases/no-such-canvas')
    const hiddenCanvas = await unscoped.get(`/api/canvases/${kept.id}`)
    expect(hiddenCanvas.status).toBe(404)
    expect(await hiddenCanvas.json()).toEqual(await missingCanvas.json())
    const missingFrame = await unscoped.patch('/api/frames/no-such-frame', { name: 'x' })
    const hiddenFrame = await unscoped.patch(`/api/frames/${frameId}`, { name: 'x' })
    expect(hiddenFrame.status).toBe(missingFrame.status)
    expect(await hiddenFrame.json()).toEqual(await missingFrame.json())
    expect((await json<Canvas[]>(await unscoped.get('/api/canvases'))).map((c) => c.id)).not.toContain(kept.id)
    const listed = await json<{ workspaces: { id: string }[] }>(await unscoped.get('/api/workspaces'))
    expect(listed.workspaces.map((ws) => ws.id)).not.toContain(workspaceId)
    const missingWs = await unscoped.get('/api/workspaces/no-such-workspace')
    const hiddenWs = await unscoped.get(`/api/workspaces/${workspaceId}`)
    expect(hiddenWs.status).toBe(404)
    expect(await hiddenWs.json()).toEqual(await missingWs.json())
    expect((await as(owner, 'ws_elsewhere').get(`/api/canvases/${kept.id}`)).status).toBe(404)
    expect(await join(owner, null, kept.id)).toEqual({ kind: 'closed', code: 4404 })
    expect(await join(owner, 'ws_archive', kept.id)).toEqual({ kind: 'closed', code: 4404 })

    const back = await json<Archived>(await archive(owner, 'ws_archive', 'unarchive'))
    expect(back).toMatchObject({ workspaceId, archived: false, changed: true })
    const shown = await json<Canvas & { frames: { id: string }[] }>(
      await as(owner, 'ws_archive').get(`/api/canvases/${kept.id}`),
    )
    expect(shown.frames.map((f) => f.id)).toEqual([frameId])
    expect((await unscoped.get(`/api/canvases/${kept.id}`)).status).toBe(200)
    expect(await join(owner, 'ws_archive', kept.id)).toEqual({ kind: 'init' })
  })

  it('closes a room open on a canvas when its workspace is archived', async () => {
    const owner = await new Client(server).signUp('roomclose@zaboka.test', 'Room')
    const canvas = await json<Canvas>(await as(owner, 'ws_room').post('/api/canvases', { name: 'Open' }))
    const closed = new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, { headers: { Cookie: owner.header() } })
      const timer = setTimeout(() => reject(new Error('the room stayed open')), 8000)
      ws.on('open', () =>
        ws.send(JSON.stringify({ type: 'join', canvasId: canvas.id, clientId: 'room', name: 'r', kind: 'user' })),
      )
      ws.on('message', (data) => {
        if (JSON.parse(String(data)).type === 'init') void archive(owner, 'ws_room', 'archive')
      })
      ws.on('close', (code) => {
        clearTimeout(timer)
        resolve(code)
      })
    })
    expect(await closed).toBe(4403)
    await archive(owner, 'ws_room', 'unarchive')
  })

  it('does not make a workspace it never saw, nor archive another account’s', async () => {
    for (const action of ['archive', 'unarchive', 'archive'] as const) {
      const never = await archive(local, 'ws_never_seen', action, action === 'unarchive' ? { dryRun: true } : {})
      expect(never.status).toBe(404)
      expect(await never.json()).toEqual({ error: 'workspace not found' })
    }
    const listed = await json<{ workspaces: { name: string }[] }>(await as(local, null).get('/api/workspaces'))
    expect(listed.workspaces.map((ws) => ws.name)).not.toContain('Zaboka ws_never_seen')

    const theirs = await archive(stranger, A, 'archive')
    expect(theirs.status).toBe(404)
    expect(await theirs.json()).toEqual({ error: 'workspace not found' })
    expect((await as(local, A).get('/api/canvases')).status).toBe(200)
  })
})

describe('through the door', () => {
  let door: Door
  let secrets: string
  const doorBase = () => door.base

  beforeAll(async () => {
    door = await startDoor({
      doopPort: server.port,
      port: doorPort,
      email: 'local@zaboka.test',
      password: 'password12345',
      agentKey,
    })
    secrets = door.secrets
  }, 30_000)

  afterAll(() => door?.stop())

  it('scopes MCP by its /mcp/w/<id> path, whatever header the caller adds', async () => {
    const alpha = await json<Canvas>(
      await fetch(`${doorBase()}/api/canvases`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...scope('door_alpha') },
        body: JSON.stringify({ name: 'Door alpha' }),
      }),
    )
    expect(alpha.workspaceId).toMatch(/^zaboka-/)
    /* the caller claims alpha in a header; the path says bravo, and the path wins */
    const agent = await mcpFor(new URL('/mcp/w/door_bravo', doorBase()), scope('door_alpha'))
    try {
      expect(await listed(agent)).not.toContain(alpha.id)
      expect((await call(agent, 'get_canvas', { canvas_id: alpha.id })).isError).toBe(true)
    } finally {
      await agent.close()
    }
    const own = await mcpFor(new URL('/mcp/w/door_alpha', doorBase()), {})
    try {
      expect(await listed(own)).toEqual([alpha.id])
    } finally {
      await own.close()
    }
  })

  it('turns ?zaboka-workspace= into a cookie that scopes the page and its socket', async () => {
    const alpha = await json<Canvas>(
      await fetch(`${doorBase()}/api/canvases`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...scope('door_page') },
        body: JSON.stringify({ name: 'Door page' }),
      }),
    )
    const handoff = await fetch(`${doorBase()}/c/${alpha.id}?zaboka-workspace=door_other&x=1`, { redirect: 'manual' })
    expect(handoff.status).toBe(302)
    expect(handoff.headers.get('location')).toBe(`/c/${alpha.id}?x=1`)
    const cookie = handoff.headers
      .getSetCookie()
      .map((line) => line.split(';')[0])
      .join('; ')
    expect(cookie).toContain('zaboka-workspace=door_other')

    const page = { Cookie: cookie }
    const listing = await fetch(`${doorBase()}/api/canvases`, { headers: page })
    expect((await json<Canvas[]>(listing)).map((c) => c.id)).not.toContain(alpha.id)
    expect((await fetch(`${doorBase()}/api/canvases/${alpha.id}`, { headers: page })).status).toBe(404)
    /* a header naming another workspace than the cookie is refused, not widened */
    const clash = await fetch(`${doorBase()}/api/canvases`, { headers: { ...page, ...scope('door_page') } })
    expect(clash.status).toBe(400)

    const socket = new Client(server)
    socket.cookies.set('zaboka-workspace', 'door_other')
    expect(await join(socket, null, alpha.id, doorPort)).toEqual({ kind: 'closed', code: 4404 })
    socket.cookies.set('zaboka-workspace', 'door_page')
    expect(await join(socket, null, alpha.id, doorPort)).toEqual({ kind: 'init' })
  })

  it('answers unscoped requests as before while ZABOKA_REQUIRE_WORKSPACE is off', async () => {
    expect((await fetch(`${doorBase()}/api/canvases`)).status).toBe(200)
    /* the harness serves no built page: the door passes on whatever Doop answers for it */
    const direct = (await fetch(`http://127.0.0.1:${server.port}/`)).status
    expect((await fetch(`${doorBase()}/`)).status).toBe(direct)
    const agent = await mcpFor(new URL('/mcp', doorBase()), {})
    await agent.close()
  })

  it('moves the local account’s unfiled canvases with zaboka/assign-workspace.mjs', () => {
    const run = (...args: string[]) => {
      const done = spawnSync(
        process.execPath,
        [
          path.join(ROOT, 'zaboka/assign-workspace.mjs'),
          'door_home',
          '--name',
          'Personal',
          '--door',
          doorBase(),
          ...args,
        ],
        { encoding: 'utf8' },
      )
      expect(done.status, done.stderr).toBe(0)
      return done.stdout
    }
    expect(run('--dry-run')).toMatch(/^would move \d+ canvas\(es\) into "Personal"/)
    expect(run()).toMatch(/^moved \d+ canvas\(es\) into "Personal"/)
    expect(run()).toMatch(/^nothing to move/)
  })

  it('archives and unarchives through the door with zaboka/archive-workspace.mjs', async () => {
    const made = await fetch(`${doorBase()}/api/canvases`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...scope('door_archive') },
      body: JSON.stringify({ name: 'Door archive' }),
    })
    const canvas = await json<Canvas>(made)
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [path.join(ROOT, 'zaboka/archive-workspace.mjs'), 'door_archive', '--door', doorBase(), ...args],
        { encoding: 'utf8' },
      )
    const ok = (...args: string[]) => {
      const done = run(...args)
      expect(done.status, done.stderr).toBe(0)
      return done.stdout
    }
    expect(ok('--dry-run')).toMatch(/^would be archived: .* with 1 canvas\(es\)/)
    expect(ok()).toMatch(/^archived: /)
    expect(ok()).toMatch(/^already archived: /)
    expect((await fetch(`${doorBase()}/api/canvases`, { headers: scope('door_archive') })).status).toBe(410)
    expect((await fetch(`${doorBase()}/api/canvases/${canvas.id}`)).status).toBe(404)
    expect(ok('--unarchive')).toMatch(/^unarchived: /)
    expect((await fetch(`${doorBase()}/api/canvases/${canvas.id}`)).status).toBe(200)

    const never = spawnSync(
      process.execPath,
      [path.join(ROOT, 'zaboka/archive-workspace.mjs'), 'door_never', '--door', doorBase()],
      { encoding: 'utf8' },
    )
    expect(never.status).toBe(1)
    expect(never.stderr).toMatch(/Doop refused \(404\)/)
  })

  it('refuses a scoped answer from a Doop that did not hold it to the scope', async () => {
    /* a Doop started without ZABOKA_WORKSPACES: it signs the door in and answers everything unscoped */
    const unscoped: HttpServer = createServer((req, res) => {
      req.resume()
      const headers: Record<string, string | string[]> = { 'content-type': 'application/json' }
      if (req.url?.startsWith('/api/auth/sign-in')) headers['set-cookie'] = ['better-auth.session_token=fake; Path=/']
      res.writeHead(200, headers)
      res.end(req.url?.startsWith('/api/auth/get-session') ? '{"session":{}}' : '[]')
    })
    await new Promise<void>((done) => unscoped.listen(0, '127.0.0.1', done))
    const address = unscoped.address()
    const upstreamPort = typeof address === 'object' && address ? address.port : 0
    const port = await freePort()
    const second = spawn(process.execPath, [path.join(ROOT, 'zaboka/door.mjs')], {
      env: { ...process.env, DOOP_DOOR_SECRETS: secrets, DOOR_PORT: String(port), DOOP_PORT: String(upstreamPort) },
      stdio: 'ignore',
    })
    try {
      const until = Date.now() + 10_000
      let plain: Response | undefined
      while (!plain && Date.now() < until) {
        plain = await fetch(`http://127.0.0.1:${port}/api/canvases`).catch(() => undefined)
        if (!plain) await new Promise((done) => setTimeout(done, 100))
      }
      expect(plain?.status).toBe(200)
      const held = await fetch(`http://127.0.0.1:${port}/api/canvases`, { headers: scope('door_page') })
      expect(held.status).toBe(502)
      expect(await held.text()).toContain('ZABOKA_WORKSPACES=true')
      const agent = await fetch(`http://127.0.0.1:${port}/mcp/w/door_page`, { method: 'POST', body: '{}' })
      expect(agent.status).toBe(502)
    } finally {
      second.kill()
      unscoped.close()
    }
  })
})

describe('with ZABOKA_REQUIRE_WORKSPACE=true on the door', () => {
  let door: Door
  let port: number
  const base = () => door.base
  const refusal = { error: 'zaboka_workspace_required' }

  /** The status a WebSocket upgrade through the door gets, or 101 when it opens. */
  const upgrade = (headers: Record<string, string>) =>
    new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers })
      ws.on('open', () => {
        ws.close()
        resolve(101)
      })
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0)
        res.resume()
        ws.terminate()
      })
      ws.on('error', () => {})
    })

  beforeAll(async () => {
    door = await startDoor({
      doopPort: server.port,
      email: 'local@zaboka.test',
      password: 'password12345',
      agentKey,
      requireWorkspace: true,
    })
    port = door.port
  }, 30_000)

  afterAll(() => door?.stop())

  it('refuses plain /mcp, unscoped /api, the page and the socket with 403', async () => {
    const mcp = await fetch(`${base()}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(mcp.status).toBe(403)
    expect(await mcp.json()).toMatchObject(refusal)
    for (const address of ['/api/canvases', '/api/auth/get-session', '/', '/c/anything']) {
      const res = await fetch(`${base()}${address}`, { redirect: 'manual' })
      expect(res.status, address).toBe(403)
      expect(await res.json(), address).toMatchObject(refusal)
    }
    expect(await upgrade({})).toBe(403)
  })

  it('lets scoped requests through: the /mcp/w/<id> path, the header and the page cookie', async () => {
    const made = await json<Canvas>(
      await fetch(`${base()}/api/canvases`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...scope('strict_one') },
        body: JSON.stringify({ name: 'Strict' }),
      }),
    )
    expect(made.workspaceId).toMatch(/^zaboka-/)
    const agent = await mcpFor(new URL('/mcp/w/strict_one', base()), {})
    try {
      expect(await listed(agent)).toEqual([made.id])
    } finally {
      await agent.close()
    }
    const handoff = await fetch(`${base()}/c/${made.id}?zaboka-workspace=strict_one`, { redirect: 'manual' })
    expect(handoff.status).toBe(302)
    const cookie = handoff.headers
      .getSetCookie()
      .map((line) => line.split(';')[0])
      .join('; ')
    const page = await fetch(`${base()}/c/${made.id}`, { headers: { Cookie: cookie } })
    expect(page.status).toBe((await fetch(`http://127.0.0.1:${server.port}/c/${made.id}`)).status)
    expect((await fetch(`${base()}/api/canvases/${made.id}`, { headers: { Cookie: cookie } })).status).toBe(200)
    expect(await upgrade({ Cookie: cookie })).toBe(101)
    expect(await upgrade(scope('strict_one'))).toBe(101)
  })

  it('keeps health checks, the built app’s files and the public /i/ and /a/ routes open', async () => {
    expect((await fetch(`${base()}/healthz`)).status).toBe(200)
    for (const address of ['/assets/missing.js', '/favicon.ico', '/i/missing.png', '/a/missing']) {
      expect((await fetch(`${base()}${address}`)).status, address).not.toBe(403)
    }
    /* an agent curls an upload ticket with no header; the ticket is the capability */
    const upload = await fetch(`${base()}/u/no-such-ticket`, { method: 'PUT', body: 'bytes' })
    expect(upload.status).toBe(410)
  })

  /* The requests Zaboka's Design sends (Zaboka: packages/zaboka-design/server/{address,scope,browser,archive}.ts):
     the scope header with a percent-encoded name on every call and WebSocket upgrade, agents at
     /mcp/w/<encoded id>, and the archive after a workspace is deleted. */
  it('serves the request shapes Zaboka sends', async () => {
    const zaboka = 'zbk:design@one'
    const named = { ...scope(zaboka, 'Design · One'), accept: 'application/json' }
    const doopId = doopWorkspaceIdFor(zaboka)

    /* opening Design: the derived workspace, made on first sight */
    const opened = await fetch(`${base()}/api/workspaces/${encodeURIComponent(doopId)}`, { headers: named })
    expect(opened.status).toBe(200)
    expect(opened.headers.get('x-zaboka-workspace-scope')).toBe(doopId)
    expect((await json<{ name: string }>(opened)).name).toBe('Design · One')

    const made = await json<Canvas>(
      await fetch(`${base()}/api/canvases`, {
        method: 'POST',
        headers: { ...named, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Zaboka shape' }),
      }),
    )
    expect(made.workspaceId).toBe(doopId)
    const other = await json<Canvas>(
      await fetch(`${base()}/api/canvases`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...scope('zbk-other') },
        body: JSON.stringify({ name: 'Elsewhere' }),
      }),
    )
    const listing = await json<Canvas[]>(await fetch(`${base()}/api/canvases`, { headers: named }))
    expect(listing.map((c) => c.id)).toEqual([made.id])
    expect((await fetch(`${base()}/api/canvases/${other.id}`, { headers: named })).status).toBe(404)

    /* the embedded browser's WebSocket: the header only, no cookie of the page's */
    const window = new Client(server)
    expect(await join(window, zaboka, made.id, port)).toEqual({ kind: 'init' })
    expect(await join(window, zaboka, other.id, port)).toEqual({ kind: 'closed', code: 4404 })

    /* the Design agent's tools */
    const agent = await mcpFor(new URL(`/mcp/w/${encodeURIComponent(zaboka)}`, base()), {})
    try {
      expect(await listed(agent)).toEqual([made.id])
      expect((await call(agent, 'get_canvas', { canvas_id: other.id })).isError).toBe(true)
    } finally {
      await agent.close()
    }

    /* deleting the workspace archives it; a second call and one Doop never saw are harmless */
    const archive = (id: string) =>
      fetch(`${base()}/api/zaboka/archive-workspace`, {
        method: 'POST',
        headers: { ...scope(id, 'Design · One'), accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ dryRun: false }),
      })
    const archived = await archive(zaboka)
    expect(archived.status).toBe(200)
    expect(await json<{ changed: boolean; canvases: unknown[] }>(archived)).toMatchObject({
      changed: true,
      canvases: [{ id: made.id }],
    })
    expect(await json<{ changed: boolean }>(await archive(zaboka))).toMatchObject({ changed: false })
    expect((await archive('zbk-never-seen')).status).toBe(404)
    expect((await fetch(`${base()}/api/canvases`, { headers: named })).status).toBe(410)
    expect((await local.get(`/api/canvases/${made.id}`)).status).toBe(404)
  })

  it('passes the deploy health check without making its throwaway workspace', async () => {
    /* zaboka/deploy.mjs healthy(): the page, the session and MCP initialize, each naming it */
    const health = { 'x-zaboka-workspace': 'doop-deploy-health' }
    const page = await fetch(`${base()}/`, { headers: health })
    expect(page.status).toBe((await fetch(`http://127.0.0.1:${server.port}/`)).status)
    const session = await json<{ session?: unknown } | null>(
      await fetch(`${base()}/api/auth/get-session`, { headers: health }),
    )
    expect(session?.session).toBeTruthy()
    const mcp = await fetch(`${base()}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...health },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'doop-deploy', version: '1' } },
      }),
    })
    expect(mcp.ok).toBe(true)
    expect((await local.get(`/api/workspaces/${doopWorkspaceIdFor('doop-deploy-health')}`)).status).toBe(404)
    expect((await local.get(`/api/workspaces/${doopWorkspaceIdFor('strict_one')}`)).status).toBe(200)
  })

  it('runs the assign and archive scripts against it', () => {
    for (const script of ['assign-workspace.mjs', 'archive-workspace.mjs']) {
      const done = spawnSync(
        process.execPath,
        [path.join(ROOT, 'zaboka', script), 'strict_scripts', '--dry-run', '--door', base()],
        { encoding: 'utf8' },
      )
      /* the assign run makes the workspace, so the archive run finds it */
      expect(done.status, `${script}: ${done.stderr}`).toBe(0)
    }
  })
})

describe('without ZABOKA_WORKSPACES', () => {
  it('ignores the header, as upstream Doop does', async () => {
    const plain = await startServer()
    try {
      const someone = await new Client(plain).signUp('plain@zaboka.test', 'Plain')
      const made = await json<Canvas>(await as(someone, A).post('/api/canvases', { name: 'Plain' }))
      expect(made.workspaceId ?? null).toBeNull()
      const listing = await as(someone, B).get('/api/canvases')
      expect(listing.headers.get('x-zaboka-workspace-scope')).toBeNull()
      expect((await json<Canvas[]>(listing)).map((c) => c.id)).toContain(made.id)
      expect((await as(someone, B).get(`/api/canvases/${made.id}`)).status).toBe(200)
    } finally {
      plain.stop()
    }
  }, 60_000)
})
