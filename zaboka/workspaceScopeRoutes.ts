/**
 * The HTTP side of the Zaboka workspace scope (zaboka/WORKSPACES.md, zaboka/workspaceScope.ts):
 * the middleware that opens the scope for a request, the /api gate that answers a canvas outside
 * it as a missing one, the one-off move of unfiled canvases into a scope, and adopting an old
 * workspace into one (zaboka/adoptWorkspace.ts).
 *
 * server/index.ts mounts these at marked seams; nothing here runs unless ZABOKA_WORKSPACES=true
 * and the request names a workspace.
 */
import type express from 'express'
import { sql } from 'drizzle-orm'
import { db } from '../server/db/index.ts'
import { store } from '../server/store.ts'
import * as workspaces from '../server/workspaces.ts'
import * as actions from '../server/actions.ts'
import { AdoptRefusal, adoptWorkspace } from './adoptWorkspace.ts'
import {
  activeScope,
  isArchivedZabokaWorkspace,
  outsideZabokaScope,
  runInScope,
  SCOPE_CONFIRM_HEADER,
  scopeFromHeaders,
  setZabokaWorkspaceArchived,
  zabokaWorkspacesEnabled,
  type ZabokaScope,
} from './workspaceScope.ts'

const SCOPE_KEY = 'zabokaScope'

const ARCHIVE_PATHS = new Set(['/api/zaboka/archive-workspace', '/api/zaboka/unarchive-workspace'])
const ARCHIVED_MESSAGE =
  'This Zaboka workspace is archived: its designs are kept but hidden. ' +
  'Unarchive it (node zaboka/archive-workspace.mjs <id> --unarchive) to use them again.'

/**
 * Opens the scope a request names. Mounted first, so every answer to a scoped request carries the
 * confirmation the door checks, then again after body parsing (`zabokaScopeResume`), so the
 * context is certain to reach the handlers whatever the body parser does with async context.
 */
export const zabokaScope: express.RequestHandler = (req, res, next) => {
  const scope = scopeFromHeaders(req.headers)
  if (!scope) return next()
  if (scope === 'invalid') {
    res.status(400).json({ error: 'X-Zaboka-Workspace must be one id of letters, digits and . _ ~ : @ -' })
    return
  }
  res.locals[SCOPE_KEY] = scope
  res.setHeader(SCOPE_CONFIRM_HEADER, scope.workspaceId)
  /* an archived workspace is not made again by using it: only (un)archiving answers */
  if (isArchivedZabokaWorkspace(scope.workspaceId) && !ARCHIVE_PATHS.has(req.path)) {
    res.status(410).json({ error: 'zaboka_workspace_archived', message: ARCHIVED_MESSAGE })
    return
  }
  /* work a request leaves behind (a timer, a queued job) inherits its context: it is no longer
     this caller's once the answer is gone */
  res.once('close', () => {
    scope.open = false
  })
  runInScope(scope, next)
}

export const zabokaScopeResume: express.RequestHandler = (_req, res, next) => {
  const scope = res.locals[SCOPE_KEY] as ZabokaScope | undefined
  if (scope) runInScope(scope, next)
  else next()
}

function defaultName(scope: ZabokaScope): string {
  return `Zaboka ${scope.zabokaId}`.slice(0, 80)
}

/**
 * The Doop workspace the current scope is held to, made on first sight with this user as its
 * owner, renamed when the caller sends another name. Undefined outside a scope; null when the
 * workspace exists and this user is not in it (someone else's: the caller gets nothing).
 */
export function zabokaWorkspaceFor(userId: string | undefined): string | null | undefined {
  const scope = activeScope()
  if (!scope) return undefined
  if (!userId) return null
  const ws = workspaces.getWorkspace(scope.workspaceId)
  if (!ws) {
    workspaces.createWorkspace(scope.name ?? defaultName(scope), userId, scope.workspaceId)
    return scope.workspaceId
  }
  if (!workspaces.isWorkspaceMember(ws.id, userId)) return null
  if (scope.name && scope.name !== ws.name && workspaces.hasRole(ws.id, userId, 'admin'))
    workspaces.renameWorkspace(ws.id, scope.name)
  return ws.id
}

const notFound = (res: express.Response, error: string) => {
  res.status(404).json({ error })
}

/** The canvas a path under /api names, for the kinds of id that lead to one. */
function canvasOfApiPath(kind: string | undefined, id: string | undefined): string | undefined {
  if (!id) return undefined
  switch (kind) {
    case 'canvases':
      return id
    case 'frames':
      return store.getFrame(id)?.canvasId
    case 'comments':
      return actions.findComment(id)?.canvasId
    case 'tasks':
      return actions.taskCanvasId(id)
    case 'feedback':
      return actions.findFeedback(id)?.canvasId
    default:
      return undefined
  }
}

/** Does the path name a canvas (or something of one) that the current request may not see? */
function hiddenCanvas(kind: string | undefined, id: string | undefined): boolean {
  const canvasId = canvasOfApiPath(kind, id)
  const canvas = canvasId ? store.getCanvas(canvasId) : undefined
  return !!canvas && outsideZabokaScope(canvas)
}

/** What each kind of route answers for an id it does not know. */
const MISSING: Record<string, string> = {
  canvases: 'not found',
  frames: 'frame not found',
  comments: 'comment not found',
  tasks: 'task not found',
  feedback: 'feedback not found',
}

/** Areas that reach past one workspace and that local Design does not use. */
const OUTSIDE_EVERY_SCOPE = new Set(['admin', 'community', 'automations'])
/** The local runner's claim, result and stop (server/localAgent.ts), whose runs carry their canvas
 *  in the run rather than in the path. */
const LOCAL_RUNNER = new Set(['poll', 'finish', 'stop'])

/**
 * Behind the session gate: a scoped request sees one workspace. Anything naming a canvas outside
 * it is answered as missing, before the canvas is loaded; other workspaces are not there. Without a
 * scope, only the canvases of an archived Zaboka workspace are answered as missing.
 */
export const zabokaScopeGate: express.RequestHandler = (req, res, next) => {
  if (!zabokaWorkspacesEnabled()) return next()
  const [, kind, id, sub] = req.path.split('/')
  const scope = activeScope()
  /* adopting needs a target, and only a scope names one */
  if (!scope && kind === 'zaboka' && id === 'adopt-workspace' && req.method === 'POST')
    return res.status(400).json({ error: 'name the workspace to adopt into with X-Zaboka-Workspace' })
  /* unscoped, only an archived workspace's canvases are hidden */
  if (!scope) return hiddenCanvas(kind, id) ? notFound(res, MISSING[kind!] ?? 'not found') : next()
  const userId = req.user!.id
  /* before the workspace is looked up, so archiving one never seen does not make it */
  if (kind === 'zaboka' && req.method === 'POST' && (id === 'archive-workspace' || id === 'unarchive-workspace'))
    return void archive(req, res, scope, id === 'archive-workspace').catch(next)
  const workspaceId = zabokaWorkspaceFor(userId)
  if (!workspaceId) return notFound(res, 'workspace not found')

  if (kind === 'zaboka' && id === 'assign-workspace' && req.method === 'POST')
    return void assignUnfiled(req, res, workspaceId)
  if (kind === 'zaboka' && id === 'adopt-workspace' && req.method === 'POST')
    return void adopt(req, res, workspaceId).catch(next)
  if (kind && OUTSIDE_EVERY_SCOPE.has(kind)) return notFound(res, 'not found')
  /* a desktop Claude Code runner takes the account's work on every canvas: not one scope's */
  if (kind === 'local-agent' && id && LOCAL_RUNNER.has(id)) return notFound(res, 'not found')

  if (hiddenCanvas(kind, id)) return notFound(res, MISSING[kind!] ?? 'not found')

  /* a canvas leaves the scope only by being deleted */
  if (kind === 'canvases' && sub === 'workspace' && req.method === 'PUT' && req.body?.workspaceId !== workspaceId)
    return res.status(400).json({ error: 'a canvas stays in its Zaboka workspace' })

  /* other workspaces, by path or by ?workspace= (fonts, agents) */
  if (kind === 'workspaces') {
    if (!id && req.method === 'GET') {
      const ws = workspaces.getWorkspace(workspaceId)
      return res.json(ws ? [workspaces.summaryFor(ws, userId)] : [])
    }
    if (id && id !== workspaceId) return notFound(res, 'workspace not found')
  }
  const asked = req.query.workspace
  if (asked !== undefined && asked !== workspaceId) return notFound(res, 'workspace not found')
  next()
}

/**
 * POST /api/zaboka/assign-workspace { dryRun? } (zaboka/assign-workspace.mjs): files every canvas
 * this user owns that is in no workspace under the scope's. Deletes nothing; a second run finds
 * nothing left to move.
 */
function assignUnfiled(req: express.Request, res: express.Response, workspaceId: string) {
  const dryRun = req.body?.dryRun === true
  const userId = req.user!.id
  const unfiled = store.allCanvases().filter((canvas) => !canvas.workspaceId && canvas.ownerId === userId)
  if (!dryRun)
    for (const canvas of unfiled) {
      store.setWorkspace(canvas.id, workspaceId)
      actions.announceTeam(canvas.id)
    }
  res.json({
    workspaceId,
    workspaceName: workspaces.getWorkspace(workspaceId)?.name ?? null,
    dryRun,
    moved: unfiled.map((canvas) => ({ id: canvas.id, name: canvas.name })),
  })
}

/**
 * POST /api/zaboka/adopt-workspace { from, dryRun? } (zaboka/adoptWorkspace.ts): moves an old
 * workspace of this user's into the scope's, and archives it. A `from` that is missing, someone
 * else's or the scope itself is 404 like any workspace this user cannot see; another Zaboka
 * workspace's scope is 409.
 */
async function adopt(req: express.Request, res: express.Response, workspaceId: string) {
  const from: unknown = req.body?.from
  if (typeof from !== 'string' || !from) return void res.status(400).json({ error: 'from must be a workspace id' })
  try {
    res.json(await adoptWorkspace({ from, to: workspaceId, userId: req.user!.id, dryRun: req.body?.dryRun === true }))
  } catch (error) {
    if (!(error instanceof AdoptRefusal)) throw error
    res.status(error.status).json({ error: error.message })
  }
}

/* ---- archiving: hidden and kept, never deleted ---- */

/** Called with each canvas whose visibility an (un)archive changed: server/index.ts drops the
 *  room connections that lost access, as it does after a share-link change. */
let onVisibilityChange: (canvasId: string) => void = () => undefined

export function whenZabokaArchiveChanges(listener: (canvasId: string) => void): void {
  onVisibilityChange = listener
}

/** Boot: reads which workspaces are archived, in a table of Zaboka's own (no upstream migration). */
export async function hydrateZabokaArchive(): Promise<void> {
  if (!zabokaWorkspacesEnabled()) return
  await db.execute(sql`
    create table if not exists zaboka_archived_workspaces (
      workspace_id text primary key,
      archived_at timestamptz not null default now()
    )`)
  const result = await db.execute(sql`select workspace_id from zaboka_archived_workspaces`)
  for (const row of result.rows as { workspace_id: string }[]) setZabokaWorkspaceArchived(row.workspace_id, true)
}

/**
 * POST /api/zaboka/archive-workspace and /api/zaboka/unarchive-workspace { dryRun? }
 * (zaboka/archive-workspace.mjs): hides the scope's workspace and every canvas in it from every
 * request, or shows them again. Owners and admins only; a workspace that was never made, or is
 * not this user's to archive, is answered as missing and is not made. Both are idempotent.
 */
async function archive(req: express.Request, res: express.Response, scope: ZabokaScope, toArchived: boolean) {
  const userId = req.user!.id
  const ws = workspaces.getWorkspace(scope.workspaceId)
  if (!ws || !workspaces.hasRole(ws.id, userId, 'admin')) return notFound(res, 'workspace not found')
  const dryRun = req.body?.dryRun === true
  const wasArchived = isArchivedZabokaWorkspace(ws.id)
  const changed = wasArchived !== toArchived
  if (!dryRun && changed) {
    await db.execute(
      toArchived
        ? sql`insert into zaboka_archived_workspaces (workspace_id) values (${ws.id}) on conflict do nothing`
        : sql`delete from zaboka_archived_workspaces where workspace_id = ${ws.id}`,
    )
    setZabokaWorkspaceArchived(ws.id, toArchived)
  }
  const canvases = store.allCanvases().filter((canvas) => canvas.workspaceId === ws.id)
  if (!dryRun && changed) for (const canvas of canvases) onVisibilityChange(canvas.id)
  res.json({
    workspaceId: ws.id,
    workspaceName: ws.name,
    dryRun,
    archived: dryRun ? wasArchived : toArchived,
    changed,
    canvases: canvases.map((canvas) => ({ id: canvas.id, name: canvas.name })),
  })
}
