#!/usr/bin/env node
// The door in front of this Doop on Zaboka's Mac mini (zaboka/README.md).
// Doop always wants an account. The door signs in once as the one local account and adds that
// session to every request and WebSocket it passes on, so nobody who opens Doop through it sees a
// login. Calls to /mcp that bring no credentials get the same account's agent key, so Zaboka's
// agents reach Doop's design tools without one.
// It listens on localhost only. Whoever can reach it is that account: keep it off networks you don't own.
// Its secrets (account.json, agent-key) live outside the repository, in DOOP_DOOR_SECRETS.
import { createServer, request } from 'node:http'
import { connect } from 'node:net'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const secrets = process.env.DOOP_DOOR_SECRETS ?? join(homedir(), 'Library/Application Support/Doop/door')
const PORT = Number(process.env.DOOR_PORT ?? 4410),
  UPSTREAM = { host: '127.0.0.1', port: Number(process.env.DOOP_PORT ?? 4400) }
const ORIGIN = `http://127.0.0.1:${PORT}` // one of Doop's TRUSTED_ORIGINS
const account = JSON.parse(readFileSync(join(secrets, 'account.json'), 'utf8'))
const SESSION = /^(?:__Secure-|__Host-)?better-auth\./
// /mcp wants OAuth or an agent key; a call that brings neither gets the local account's key
// (agent-key, revocable in Doop under Settings -> Agent keys).
const agentKey = (() => {
  try {
    return readFileSync(join(secrets, 'agent-key'), 'utf8').trim()
  } catch {
    return ''
  }
})()
const forAgents = (url, headers) =>
  agentKey && /^\/mcp(?:[/?]|$)/.test(url ?? '') && !headers.authorization
    ? { ...headers, authorization: `Bearer ${agentKey}` }
    : headers
const log = (...words) => console.log(new Date().toISOString(), ...words)

// ---- the one session
let cookies = new Map(),
  checkedAt = 0,
  signing
const cookieHeader = () => [...cookies].map(([name, value]) => `${name}=${value}`).join('; ')
function keep(setCookies) {
  for (const line of setCookies ?? []) {
    const [pair] = line.split(';'),
      at = pair.indexOf('=')
    const name = pair.slice(0, at).trim(),
      value = pair.slice(at + 1).trim()
    if (!SESSION.test(name)) continue
    if (value && !/max-age=0\b/i.test(line)) cookies.set(name, value)
    else cookies.delete(name)
  }
}
async function signIn() {
  const answer = await fetch(`http://${UPSTREAM.host}:${UPSTREAM.port}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ email: account.email, password: account.password }),
  })
  if (!answer.ok) throw new Error(`Doop refused the local account (${answer.status}).`)
  cookies = new Map()
  keep(answer.headers.getSetCookie())
  if (!cookies.size) throw new Error('Doop signed in without a session cookie.')
  checkedAt = Date.now()
  log('signed in as the local account')
}
async function signedIn() {
  if (cookies.size && Date.now() - checkedAt < 60_000) return
  return (signing ??= (async () => {
    try {
      if (cookies.size) {
        const answer = await fetch(`http://${UPSTREAM.host}:${UPSTREAM.port}/api/auth/get-session`, {
          headers: { cookie: cookieHeader() },
        })
        if (answer.ok && (await answer.json().catch(() => null))?.session) {
          keep(answer.headers.getSetCookie())
          checkedAt = Date.now()
          return
        }
      }
      await signIn()
    } finally {
      signing = undefined
    }
  })())
}
/** The visitor's own cookies, minus any session of theirs, plus the local account's. */
function withSession(headers) {
  const own = String(headers.cookie ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part && !SESSION.test(part.split('=')[0]))
  return { ...headers, cookie: [...own, cookieHeader()].join('; ') }
}

// ---- the Zaboka workspace a request works in (zaboka/WORKSPACES.md)
// Named by the path /mcp/w/<id> (agents), else the X-Zaboka-Workspace header, else the
// zaboka-workspace cookie the iframe handoff below sets. Doop holds a named request to that
// workspace's canvases and confirms it with X-Zaboka-Workspace-Scope; an answer without the
// confirmation is refused here, so a Doop started without ZABOKA_WORKSPACES fails closed.
const SCOPE = 'x-zaboka-workspace',
  SCOPE_NAME = 'x-zaboka-workspace-name',
  SCOPE_CONFIRM = 'x-zaboka-workspace-scope'
const SCOPE_COOKIE = 'zaboka-workspace',
  SCOPE_NAME_COOKIE = 'zaboka-workspace-name'
const ZABOKA_ID = /^[A-Za-z0-9._~:@-]{1,200}$/
const MCP_SCOPED = /^\/mcp\/w\/([^/?#]+)\/?(\?.*)?$/
function cookieValue(headers, name) {
  for (const part of String(headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at > 0 && part.slice(0, at).trim() === name) {
      try {
        return decodeURIComponent(part.slice(at + 1).trim())
      } catch {
        return part.slice(at + 1).trim()
      }
    }
  }
  return undefined
}
/** The address to pass on and the headers naming its scope, or an error to answer with. A caller
 *  can narrow a request to a workspace but never widen one: the path wins over the header and the
 *  cookie, and a header and cookie that disagree are refused. */
function scoped(url, headers) {
  const out = { ...headers }
  delete out[SCOPE]
  delete out[SCOPE_NAME]
  const fromPath = MCP_SCOPED.exec(url ?? '')
  if (fromPath) {
    let id
    try {
      id = decodeURIComponent(fromPath[1])
    } catch {
      return { error: 'the workspace in /mcp/w/<id> is not a valid id' }
    }
    if (!ZABOKA_ID.test(id)) return { error: 'the workspace in /mcp/w/<id> is not a valid id' }
    out[SCOPE] = id
    if (typeof headers[SCOPE_NAME] === 'string') out[SCOPE_NAME] = headers[SCOPE_NAME]
    return { url: `/mcp${fromPath[2] ?? ''}`, headers: out, scope: id }
  }
  if (Array.isArray(headers[SCOPE])) return { error: 'X-Zaboka-Workspace was sent more than once' }
  const fromHeader = headers[SCOPE],
    fromCookie = cookieValue(headers, SCOPE_COOKIE)
  if (fromHeader !== undefined && fromCookie !== undefined && fromHeader !== fromCookie)
    return { error: 'X-Zaboka-Workspace and the zaboka-workspace cookie name different workspaces' }
  const id = fromHeader ?? fromCookie
  if (id === undefined) return { url, headers: out }
  if (!ZABOKA_ID.test(id)) return { error: 'X-Zaboka-Workspace is not a valid id' }
  out[SCOPE] = id
  const name = fromHeader !== undefined ? headers[SCOPE_NAME] : cookieValue(headers, SCOPE_NAME_COOKIE)
  if (typeof name === 'string' && name) out[SCOPE_NAME] = fromHeader !== undefined ? name : encodeURIComponent(name)
  return { url, headers: out, scope: id }
}
const refuse = (res, status, words) => {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
  res.end(words)
}
const UNSCOPED_DOOP =
  'Doop answered without holding this request to its Zaboka workspace. Start Doop with ZABOKA_WORKSPACES=true.'

/* ZABOKA_REQUIRE_WORKSPACE=true: every request must name a Zaboka workspace (zaboka/WORKSPACES.md).
   Off by default, so Zaboka can keep calling plain /mcp and opening Design unscoped until it always
   sends its workspace. What stays open names no canvas a scope could hide: health checks, OAuth
   metadata, the built app's files and the public /i/ and /a/ routes, as they are public anyway,
   and /u/<token>: an agent curls its upload there with no header, and the single-use ticket, minted
   by a call already held to its workspace, carries its canvas. */
const REQUIRE_SCOPE = process.env.ZABOKA_REQUIRE_WORKSPACE === 'true'
const NEEDS_NO_SCOPE = /^\/(?:healthz(?:\/|$)|\.well-known\/|assets\/|i\/|a\/|u\/|bg\/|icons\/|photos\/)/
const SCOPE_REQUIRED =
  'Name a Zaboka workspace: X-Zaboka-Workspace: <id>, /mcp/w/<id> for agents, or ?zaboka-workspace=<id> on the page address.'
/** Does this unscoped address get refused? A top-level file of the built app (favicon.ico) passes. */
function refusedUnscoped(url) {
  if (!REQUIRE_SCOPE) return false
  const path = (url ?? '/').split(/[?#]/)[0]
  if (NEEDS_NO_SCOPE.test(path)) return false
  return !/^\/[^/]+\.[A-Za-z0-9]+$/.test(path)
}
function refuseUnscoped(res) {
  res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify({ error: 'zaboka_workspace_required', message: SCOPE_REQUIRED }))
}

/* Zaboka's Design window opens a canvas with ?zaboka-workspace=<id> (and optionally
   ?zaboka-workspace-name=) so everything that page loads, its WebSocket included, stays in that
   workspace. A page cannot add a header to its own requests, so the door keeps the workspace in a
   cookie and moves on to the same address without the parameters, as it does for the theme. */
function scopeCookies(url) {
  const id = url.searchParams.get('zaboka-workspace')
  if (id === null) return []
  if (!ZABOKA_ID.test(id)) return null
  const name = url.searchParams.get('zaboka-workspace-name')
  url.searchParams.delete('zaboka-workspace')
  url.searchParams.delete('zaboka-workspace-name')
  const cookie = (key, value) => `${key}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax`
  return [
    cookie(SCOPE_COOKIE, id),
    name ? cookie(SCOPE_NAME_COOKIE, name.slice(0, 80)) : `${SCOPE_NAME_COOKIE}=; Path=/; Max-Age=0`,
  ]
}

/* Zaboka's Design window opens a canvas with ?zaboka-theme=light|dark so Doop
   matches Zaboka's look. Doop keeps its choice in localStorage ('doop-theme',
   src/lib/theme.ts, read by index.html before the bundle), so the door saves
   it there and moves on to the same address without the parameter. Doop's
   own code is untouched, so upstream merges stay clean. */
function handoff(req, res) {
  if (req.method !== 'GET' || !/[?&]zaboka-(?:theme|workspace)=/.test(req.url ?? '')) return false
  const url = new URL(req.url, 'http://door')
  const scopeSet = scopeCookies(url)
  if (scopeSet === null) {
    refuse(res, 400, 'zaboka-workspace must be one id of letters, digits and . _ ~ : @ -')
    return true
  }
  const theme = url.searchParams.get('zaboka-theme')
  const themed = theme === 'light' || theme === 'dark'
  if (themed) url.searchParams.delete('zaboka-theme')
  const next = url.pathname + (url.search || '') + url.hash
  if (!themed) {
    if (!scopeSet.length) return false
    res.writeHead(302, { location: next, 'set-cookie': scopeSet, 'cache-control': 'no-store' })
    res.end()
    return true
  }
  const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }
  res.writeHead(200, scopeSet.length ? { ...headers, 'set-cookie': scopeSet } : headers)
  res.end(
    `<!doctype html><meta charset="utf-8"><style>html{background:${theme === 'dark' ? '#0a0a0a' : '#fff'}}</style><script>try{localStorage.setItem('doop-theme',${JSON.stringify(theme)})}catch{}location.replace(${JSON.stringify(next)})</script>`,
  )
  return true
}

const server = createServer(async (req, res) => {
  if (handoff(req, res)) return
  const pass = scoped(req.url, req.headers)
  if (pass.error) {
    req.resume()
    return refuse(res, 400, pass.error)
  }
  if (!pass.scope && refusedUnscoped(pass.url)) {
    req.resume()
    return refuseUnscoped(res)
  }
  try {
    // Sign out would end the session everyone shares: answer it here and leave the session alone.
    if (req.method === 'POST' && req.url?.startsWith('/api/auth/sign-out')) {
      req.resume()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"success":true}')
      return
    }
    await signedIn()
  } catch (error) {
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(`Doop is not answering yet. ${error.message}`)
    return
  }
  const upstream = request(
    { ...UPSTREAM, method: req.method, path: pass.url, headers: forAgents(pass.url, withSession(pass.headers)) },
    (answer) => {
      if (pass.scope && !answer.headers[SCOPE_CONFIRM]) {
        answer.resume()
        return refuse(res, 502, UNSCOPED_DOOP)
      }
      const headers = { ...answer.headers }
      if (headers['set-cookie']) {
        keep(headers['set-cookie'])
        // the visitor never holds the session: it stays here
        const others = headers['set-cookie'].filter((line) => !SESSION.test(line.split('=')[0].trim()))
        if (others.length) headers['set-cookie'] = others
        else delete headers['set-cookie']
      }
      res.writeHead(answer.statusCode ?? 502, headers)
      answer.pipe(res)
    },
  )
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Doop is not answering.')
  })
  req.pipe(upstream)
})

server.on('upgrade', async (req, socket, head) => {
  const pass = scoped(req.url, req.headers)
  if (pass.error) {
    socket.end(`HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`)
    return
  }
  if (!pass.scope && REQUIRE_SCOPE) {
    const body = JSON.stringify({ error: 'zaboka_workspace_required', message: SCOPE_REQUIRED })
    socket.end(
      `HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    )
    return
  }
  try {
    await signedIn()
  } catch {
    socket.destroy()
    return
  }
  const upstream = connect(UPSTREAM.port, UPSTREAM.host, () => {
    const headers = withSession(pass.headers)
    const lines = Object.entries(headers).flatMap(([name, value]) =>
      Array.isArray(value) ? value.map((one) => `${name}: ${one}`) : [`${name}: ${value}`],
    )
    upstream.write(`${req.method} ${pass.url} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`)
    if (head?.length) upstream.write(head)
    if (!pass.scope) {
      upstream.pipe(socket)
      socket.pipe(upstream)
      return
    }
    /* a scoped socket opens only when Doop's handshake confirms the scope */
    let answer = Buffer.alloc(0)
    const read = (chunk) => {
      answer = Buffer.concat([answer, chunk])
      const end = answer.indexOf('\r\n\r\n')
      if (end < 0) {
        if (answer.length > 64 * 1024) endBoth()
        return
      }
      upstream.off('data', read)
      const confirmed = answer
        .subarray(0, end)
        .toString('latin1')
        .split('\r\n')
        .some((line) => line.toLowerCase().startsWith(`${SCOPE_CONFIRM}:`))
      if (!confirmed) {
        log(UNSCOPED_DOOP)
        endBoth()
        return
      }
      socket.write(answer)
      upstream.pipe(socket)
      socket.pipe(upstream)
    }
    upstream.on('data', read)
    upstream.once('close', endBoth)
  })
  function endBoth() {
    upstream.destroy()
    socket.destroy()
  }
  upstream.on('error', endBoth)
  socket.on('error', endBoth)
})

server.listen(PORT, '127.0.0.1', () =>
  log(
    `door open on http://127.0.0.1:${PORT} -> Doop on ${UPSTREAM.host}:${UPSTREAM.port}${REQUIRE_SCOPE ? ', every request must name a Zaboka workspace' : ''}`,
  ),
)
signedIn().catch((error) => log('Doop is not up yet:', error.message))
