/**
 * Zaboka workspace scope (zaboka/WORKSPACES.md): a request that names a Zaboka workspace sees
 * and changes only the canvases of that workspace's Doop workspace. The scope rides the request
 * in an AsyncLocalStorage, so the checks sit where Doop already decides access (`canvasRole`,
 * `canvasesFor`, the room's join) instead of in every route.
 *
 * This module is pure: it imports nothing of Doop's but its settings, so access.ts and
 * workspaces.ts can call it without import cycles. What needs the store lives in
 * zaboka/workspaceScopeRoutes.ts.
 *
 * Off unless ZABOKA_WORKSPACES=true: an upstream deployment never sees any of it.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'
import { env } from '../server/env.ts'

/** the Zaboka workspace id; the door sets it from its path, header or cookie */
export const SCOPE_HEADER = 'x-zaboka-workspace'
/** an optional display name for the Doop workspace, percent-encoded when it is not ASCII */
export const SCOPE_NAME_HEADER = 'x-zaboka-workspace-name'
/** Doop's answer to a scoped request: the Doop workspace it was held to. The door refuses a
 *  scoped request whose answer lacks it, so a Doop started without ZABOKA_WORKSPACES fails
 *  closed instead of answering unscoped. */
export const SCOPE_CONFIRM_HEADER = 'x-zaboka-workspace-scope'

/** Opaque, but URL- and cookie-safe, so the same id works in a header, a path and a cookie. */
const ZABOKA_ID = /^[A-Za-z0-9._~:@-]{1,200}$/
const NAME_LIMIT = 80

export interface ZabokaScope {
  zabokaId: string
  /** the Doop workspace this scope is held to */
  workspaceId: string
  name?: string
  /** False once the request (or socket) that opened the scope is gone: a timer or a background
   *  job started inside it inherits the context, and must not stay scoped forever. */
  open: boolean
}

const storage = new AsyncLocalStorage<ZabokaScope>()

export function zabokaWorkspacesEnabled(): boolean {
  return env.ZABOKA_WORKSPACES
}

/** The Doop workspace a Zaboka workspace maps to. Derived, not looked up: the mapping is the
 *  workspace's own id in Doop's database, so it survives restarts and needs no second store. */
export function doopWorkspaceIdFor(zabokaId: string): string {
  return `zaboka-${createHash('sha256').update(zabokaId).digest('base64url').slice(0, 16)}`
}

const DERIVED_ID = /^zaboka-[A-Za-z0-9_-]{16}$/

/** Is this Doop workspace id one `doopWorkspaceIdFor` made: some Zaboka workspace's scope? The hash
 *  cannot be undone, so this says only that it is a scope, not whose. */
export function isScopeWorkspaceId(workspaceId: string): boolean {
  return DERIVED_ID.test(workspaceId)
}

export function isZabokaWorkspaceId(value: string): boolean {
  return ZABOKA_ID.test(value)
}

/** A display name as sent: percent-decoded when it decodes, control characters dropped, trimmed. */
export function cleanScopeName(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  let name = raw
  try {
    name = decodeURIComponent(raw)
  } catch {
    /* not percent-encoded: take it as it is */
  }
  name = [...name]
    .filter((char) => char >= ' ' && char !== '\u007f')
    .join('')
    .trim()
    .slice(0, NAME_LIMIT)
  return name || undefined
}

const one = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value)

/**
 * The scope a request's headers ask for: undefined when it names none (or the feature is off),
 * 'invalid' when it names one badly (a repeated header, a malformed id).
 */
export function scopeFromHeaders(headers: IncomingHttpHeaders): ZabokaScope | undefined | 'invalid' {
  if (!zabokaWorkspacesEnabled()) return undefined
  const raw = headers[SCOPE_HEADER]
  if (raw === undefined) return undefined
  if (Array.isArray(raw) || !isZabokaWorkspaceId(raw)) return 'invalid'
  return {
    zabokaId: raw,
    workspaceId: doopWorkspaceIdFor(raw),
    name: cleanScopeName(one(headers[SCOPE_NAME_HEADER])),
    open: true,
  }
}

export function runInScope<T>(scope: ZabokaScope, work: () => T): T {
  return storage.run(scope, work)
}

/** The scope the current request runs in, open or not (where a write lands). */
export function activeScope(): ZabokaScope | undefined {
  return storage.getStore()
}

/** Doop workspaces whose Zaboka workspace was archived (zaboka/workspaceScopeRoutes.ts keeps
 *  this in step with its table). Their canvases are hidden from everyone, scoped or not, until
 *  unarchived; nothing of theirs is deleted. */
const archived = new Set<string>()

export function isArchivedZabokaWorkspace(workspaceId: string): boolean {
  return archived.has(workspaceId)
}

export function setZabokaWorkspaceArchived(workspaceId: string, isArchived: boolean): void {
  if (isArchived) archived.add(workspaceId)
  else archived.delete(workspaceId)
}

/** Is this canvas hidden from the current request? While a scope is open, every canvas outside
 *  it (a personal canvas, with no workspace, is outside every scope); always, a canvas of an
 *  archived Zaboka workspace. */
export function outsideZabokaScope(canvas: { workspaceId?: string | null }): boolean {
  if (canvas.workspaceId && archived.has(canvas.workspaceId)) return true
  const scope = storage.getStore()
  return !!scope?.open && canvas.workspaceId !== scope.workspaceId
}

/** The canvas, or undefined when the current scope hides it: what a lookup returns for a canvas
 *  that does not exist, so the caller answers both the same way. */
export function visibleInZabokaScope<T extends { workspaceId?: string | null }>(canvas: T | undefined): T | undefined {
  return canvas && outsideZabokaScope(canvas) ? undefined : canvas
}

/**
 * Room (WebSocket) seam: the scope a socket's upgrade request named, entered at the top of each of
 * its messages (one line in the handler, so the upstream handler keeps its shape). A malformed
 * scope ends the socket at once.
 */
export function zabokaSocketScope(
  upgradeReq: IncomingMessage,
  socket: { terminate(): void; once(event: 'close', listener: () => void): unknown },
): () => void {
  const scope = scopeFromHeaders(upgradeReq.headers)
  if (scope === undefined) return () => undefined
  if (scope === 'invalid') {
    socket.terminate()
    return () => undefined
  }
  socket.once('close', () => {
    scope.open = false
  })
  return () => storage.enterWith(scope)
}
