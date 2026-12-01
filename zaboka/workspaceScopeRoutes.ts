/**
 * The HTTP side of the Zaboka workspace scope (zaboka/WORKSPACES.md, zaboka/workspaceScope.ts):
 * the middleware that opens the scope for a request, the /api gate that answers a canvas outside
 * it as a missing one, and the one-off move of unfiled canvases into a scope.
 *
 * server/index.ts mounts these at marked seams; nothing here runs unless ZABOKA_WORKSPACES=true
 * and the request names a workspace.
 */
import type express from 'express'
import { store } from '../server/store.ts'
import * as workspaces from '../server/workspaces.ts'
import * as actions from '../server/actions.ts'
import {
  activeScope,
  outsideZabokaScope,
  runInScope,
  SCOPE_CONFIRM_HEADER,
  scopeFromHeaders,
  type ZabokaScope,
} from './workspaceScope.ts'

const SCOPE_KEY = 'zabokaScope'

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

/**
 * Behind the session gate: a scoped request sees one workspace. Anything naming a canvas outside
 * it is answered as missing, before the canvas is loaded; other workspaces are not there.
 */
export const zabokaScopeGate: express.RequestHandler = (req, res, next) => {
  const scope = activeScope()
  if (!scope) return next()
  const userId = req.user!.id
  const workspaceId = zabokaWorkspaceFor(userId)
  if (!workspaceId) return notFound(res, 'workspace not found')

  const [, kind, id, sub] = req.path.split('/')
  if (kind === 'zaboka' && id === 'assign-workspace' && req.method === 'POST')
    return void assignUnfiled(req, res, workspaceId)
  if (kind && OUTSIDE_EVERY_SCOPE.has(kind)) return notFound(res, 'not found')

  const canvasId = canvasOfApiPath(kind, id)
  const canvas = canvasId ? store.getCanvas(canvasId) : undefined
  if (canvas && outsideZabokaScope(canvas)) return notFound(res, MISSING[kind!] ?? 'not found')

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
