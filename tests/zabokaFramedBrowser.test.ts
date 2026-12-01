import { createServer, request, type IncomingMessage, type Server as HttpServer } from 'node:http'
import { connect } from 'node:net'
import express from 'express'
import type { Frame, Page } from 'puppeteer-core'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'
import { findBrowserPath } from '../server/screenshot.ts'
import { pagePerTest } from './browser.ts'
import { Client, freePort, startServer, type Server } from './harness.ts'
import { startDoor, type Door } from './zabokaDoor.ts'

/*
 * The door's page handoff in a real browser: a parent page iframes the door with
 * ?zaboka-workspace=<id>, as a Zaboka page embedding Design would. The door answers with the
 * scope cookie (SameSite=Lax) and the canvas address; everything the app in the frame loads
 * afterwards, its socket included, must carry that cookie and come back confirmed in scope.
 *
 * The door runs with ZABOKA_REQUIRE_WORKSPACE=true, so a request that lost the cookie is refused
 * outright instead of quietly answering unscoped.
 */

const SCOPE_CONFIRM = 'x-zaboka-workspace-scope'
/** what Doop itself answers; everything else is the built app */
const TO_DOOP = /^\/(?:api|ws|mcp|a|i|u|healthz|\.well-known)(?:\/|$|\?)/

/**
 * Doop as production serves it: the built client and the API on one origin. The test Doop runs
 * without a build, so the built app is served here and the rest passed to it. Like Doop's own
 * scope middleware, which marks every answer to a scoped request, the app's files carry the
 * confirmation the door checks.
 */
function servedWithBuild(doopPort: number, builtDir: string): Promise<{ server: HttpServer; port: number }> {
  const app = express()
  app.use((req, res, next) => {
    const scope = req.headers['x-zaboka-workspace']
    if (typeof scope === 'string') res.setHeader(SCOPE_CONFIRM, scope)
    next()
  })
  app.use(express.static(builtDir, { index: false }))
  app.get('*', (_req, res) => res.sendFile('index.html', { root: builtDir }))
  const server = createServer((req, res) => {
    if (!TO_DOOP.test(req.url ?? '')) return void app(req, res)
    const upstream = request(
      { host: '127.0.0.1', port: doopPort, method: req.method, path: req.url, headers: req.headers },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers)
        answer.pipe(res)
      },
    )
    upstream.on('error', () => res.destroy())
    req.pipe(upstream)
  })
  server.on('upgrade', (req: IncomingMessage, socket, head) => {
    const upstream = connect(doopPort, '127.0.0.1', () => {
      const lines = Object.entries(req.headers).flatMap(([name, value]) =>
        Array.isArray(value) ? value.map((one) => `${name}: ${one}`) : [`${name}: ${value}`],
      )
      upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`)
      if (head.length) upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
  })
  return new Promise((done) =>
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      done({ server, port: typeof address === 'object' && address ? address.port : 0 })
    }),
  )
}

/** A page that embeds the door, as a Zaboka page would; reachable as 127.0.0.1 and as localhost. */
function embedding(): Promise<{ server: HttpServer; port: number }> {
  const server = createServer((req, res) => {
    const src = new URL(req.url ?? '/', 'http://parent').searchParams.get('src') ?? ''
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(
      `<!doctype html><meta charset="utf-8"><title>Zaboka</title>` +
        `<iframe id="design" src="${src.replace(/"/g, '&quot;')}" style="width:1200px;height:800px;border:0"></iframe>`,
    )
  })
  return new Promise((done) =>
    server.listen(0, () => {
      const address = server.address()
      done({ server, port: typeof address === 'object' && address ? address.port : 0 })
    }),
  )
}

interface DoorCall {
  url: string
  cookie?: string
  scope?: string
}

/** What the page sends the door, as Chrome's network layer saw it: each API call with the cookies
 *  it carried and the scope Doop confirmed, and the app's socket with its handshake and the canvas
 *  its room sent. DevTools leaves cookies out of a socket's handshake headers, so for the socket
 *  the door's own rule is the witness: it refuses an upgrade that names no workspace. */
async function doorTraffic(page: Page, base: string) {
  const seen = {
    api: [] as DoorCall[],
    socket: undefined as (DoorCall & { status?: number; init?: string }) | undefined,
  }
  const calls = new Map<string, DoorCall>()
  let socketId: string | undefined
  const cdp = await page.createCDPSession()
  await cdp.send('Network.enable')
  cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
    if (!request.url.startsWith(`${base}/api/`)) return
    const call = { ...calls.get(requestId), url: request.url }
    calls.set(requestId, call)
    seen.api.push(call)
  })
  cdp.on('Network.requestWillBeSentExtraInfo', ({ requestId, headers }) => {
    const call = calls.get(requestId) ?? { url: '' }
    call.cookie = headers.Cookie ?? headers.cookie
    calls.set(requestId, call)
  })
  cdp.on('Network.responseReceived', ({ requestId, response }) => {
    const call = calls.get(requestId)
    if (call) call.scope = response.headers['x-zaboka-workspace-scope']
  })
  cdp.on('Network.webSocketCreated', ({ requestId, url }) => {
    if (seen.socket || !url.startsWith(base.replace('http', 'ws'))) return
    socketId = requestId
    seen.socket = { url }
  })
  cdp.on('Network.webSocketHandshakeResponseReceived', ({ requestId, response }) => {
    if (requestId !== socketId || !seen.socket) return
    seen.socket.status = response.status
    seen.socket.scope = response.headers['x-zaboka-workspace-scope']
  })
  cdp.on('Network.webSocketFrameReceived', ({ requestId, response }) => {
    if (requestId !== socketId || !seen.socket) return
    const message = JSON.parse(response.payloadData) as { type?: string; canvas?: { id: string } }
    if (message.type === 'init') seen.socket.init = message.canvas?.id
  })
  return seen
}

/** The design frame once it has followed the handoff to the canvas address. */
async function designFrame(page: Page, door: Door, canvasId: string): Promise<Frame> {
  const at = `${door.base}/c/${canvasId}`
  const frame = await page.waitForFrame((candidate) => candidate.url().split('?')[0] === at)
  await frame.waitForFunction(() => document.readyState === 'complete')
  return frame
}

/** What the framed page's own fetch of an address gets: status, the scope confirmation, the body. */
function fetchIn(frame: Frame, address: string) {
  return frame.evaluate(async (url) => {
    const res = await fetch(url, { credentials: 'same-origin' })
    return { status: res.status, scope: res.headers.get('x-zaboka-workspace-scope'), body: await res.text() }
  }, address)
}

/** How the framed page's own socket fares joining a canvas room: its init, or the close code. */
function joinIn(frame: Frame, canvasId: string) {
  return frame.evaluate(
    (id) =>
      new Promise<string>((done) => {
        const ws = new WebSocket(`ws://${location.host}/ws`)
        const timer = setTimeout(() => done('no answer'), 8000)
        ws.onopen = () =>
          ws.send(
            JSON.stringify({ type: 'join', canvasId: id, clientId: `framed-${Date.now()}`, name: 'f', kind: 'user' }),
          )
        ws.onmessage = (event) => {
          if (JSON.parse(String(event.data)).type !== 'init') return
          clearTimeout(timer)
          ws.close()
          done('init')
        }
        ws.onclose = (event) => {
          clearTimeout(timer)
          done(`closed ${event.code}`)
        }
      }),
    canvasId,
  )
}

describe.skipIf(!findBrowserPath())('the door framed in another page', () => {
  let doop: Server
  let front: { server: HttpServer; port: number }
  let parent: { server: HttpServer; port: number }
  let door: Door
  let inScope: string
  let otherScope: string
  const pages = pagePerTest()

  beforeAll(async () => {
    const doorPort = await freePort()
    doop = await startServer({ ZABOKA_WORKSPACES: 'true', TRUSTED_ORIGINS: `http://127.0.0.1:${doorPort}` })
    const local = await new Client(doop).signUp('framed@zaboka.test', 'Framed')
    const key = await local.post('/api/agent-keys', { name: 'door' })
    const agentKey = ((await key.json()) as { secret: string }).secret
    front = await servedWithBuild(doop.port, inject('browserRig')!.builtDir)
    door = await startDoor({
      doopPort: front.port,
      port: doorPort,
      email: 'framed@zaboka.test',
      password: 'password12345',
      agentKey,
      requireWorkspace: true,
    })
    parent = await embedding()
    const made = async (workspace: string, name: string) => {
      const res = await fetch(`${door.base}/api/canvases`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-zaboka-workspace': workspace },
        body: JSON.stringify({ name }),
      })
      return ((await res.json()) as { id: string }).id
    }
    inScope = await made('framed_here', 'Framed here')
    otherScope = await made('framed_elsewhere', 'Framed elsewhere')
  }, 90_000)

  afterAll(async () => {
    door?.stop()
    await new Promise((done) => parent?.server.close(done))
    await new Promise((done) => front?.server.close(done))
    doop?.stop()
  })

  const embedded = (host: string) => {
    const src = `${door.base}/c/${inScope}?zaboka-workspace=framed_here`
    return `http://${host}:${parent.port}/?src=${encodeURIComponent(src)}`
  }

  it('keeps the app, its requests and its socket in the workspace when the parent is same-site', async () => {
    const page = await pages.open()
    await page.setViewport({ width: 1300, height: 900 })
    const traffic = await doorTraffic(page, door.base)
    /* 127.0.0.1 on another port is the door's own site: the Lax cookie is set and sent */
    await page.goto(embedded('127.0.0.1'))
    const frame = await designFrame(page, door, inScope)

    /* the app opened the canvas over its own socket: the door let the upgrade through (it refuses
       one that names no workspace), Doop confirmed the scope, and the room sent the canvas */
    await expect.poll(() => traffic.socket?.init, { timeout: 20_000 }).toBe(inScope)
    expect(traffic.socket).toMatchObject({ url: `${door.base.replace('http', 'ws')}/ws`, status: 101 })
    expect(traffic.socket?.scope).toBeTruthy()
    /* and every API call the app made carried the cookie and came back confirmed in scope */
    await expect.poll(() => traffic.api.length > 0 && traffic.api.every((call) => call.cookie && call.scope)).toBe(true)
    for (const call of traffic.api) {
      expect(call.cookie, call.url).toContain('zaboka-workspace=framed_here')
      expect(call.scope, call.url).toBe(traffic.socket?.scope)
    }

    const listed = await fetchIn(frame, '/api/canvases')
    expect(listed.status).toBe(200)
    expect(listed.scope).toBeTruthy()
    const ids = (JSON.parse(listed.body) as { id: string }[]).map((canvas) => canvas.id)
    expect(ids).toContain(inScope)
    expect(ids).not.toContain(otherScope)

    const theirs = await fetchIn(frame, `/api/canvases/${otherScope}`)
    expect(theirs.status).toBe(404)

    expect(await joinIn(frame, inScope)).toBe('init')
    expect(await joinIn(frame, otherScope)).toBe('closed 4404')
  }, 60_000)

  it('loses the workspace when the parent is another site, and the door refuses what follows', async () => {
    const page = await pages.open()
    /* localhost is another site than 127.0.0.1: Chrome neither stores a Lax cookie set in a
       cross-site frame nor sends one there, so nothing after the handoff names the workspace */
    await page.goto(embedded('localhost'))
    const frame = await designFrame(page, door, inScope)
    const landed = await frame.evaluate(() => document.body.innerText)
    expect(JSON.parse(landed)).toMatchObject({ error: 'zaboka_workspace_required' })

    const listed = await fetchIn(frame, '/api/canvases')
    expect(listed.status).toBe(403)
    expect(listed.scope).toBeNull()
    expect(await joinIn(frame, inScope)).not.toBe('init')
  }, 60_000)
})
