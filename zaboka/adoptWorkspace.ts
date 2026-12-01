/**
 * Adopting an old Doop workspace into a Zaboka scope (zaboka/WORKSPACES.md, "Adopting an old
 * workspace"). Zaboka's Design used to make a Doop workspace of its own per Zaboka workspace; the
 * scope's derived workspace is now the one, so this moves everything of the old one into it:
 * canvases (everything else of a canvas is keyed to the canvas and follows it), the font library
 * (rows keep their asset ids, so every frame loading a face keeps loading it), the assets the
 * workspace holds rather than a canvas, custom agents and changes to the built-in agents.
 *
 * Every row moves in one database transaction; the in-memory mirrors follow once it has
 * committed. Nothing is overwritten: a moved name that is taken in the target gets a suffix, and a
 * built-in agent the target already changed keeps the target's change (the old one stays behind,
 * archived with its workspace). The emptied workspace is archived, never deleted, and a second run
 * finds nothing left to move.
 */
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../server/db/index.ts'
import * as t from '../server/db/schema.ts'
import { store } from '../server/store.ts'
import * as workspaces from '../server/workspaces.ts'
import * as actions from '../server/actions.ts'
import { hydrateFonts } from '../server/fonts.ts'
import { hydrateCustomAgents } from '../server/customAgents.ts'
import { MAX_CANVAS_NAME } from '../shared/pages.ts'
import { MAX_AGENT_NAME } from '../shared/customAgents.ts'
import { isScopeWorkspaceId, setZabokaWorkspaceArchived } from './workspaceScope.ts'

export interface AdoptCounts {
  canvases: number
  fonts: number
  assets: number
  agents: number
  agentOverrides: number
}

export interface AdoptResult {
  from: string
  to: string
  dryRun: boolean
  moved: AdoptCounts
}

/** Why an adoption was refused, with the status the route answers. */
export class AdoptRefusal extends Error {
  constructor(
    readonly status: 404 | 409,
    message: string,
  ) {
    super(message)
  }
}

/** The longest custom agent handle (shared/customAgents.ts: 2 to 24 lowercase letters and digits). */
const MAX_HANDLE = 24

interface Plan {
  canvases: { id: string; name: string }[]
  fonts: { id: string; family: string }[]
  assetIds: string[]
  agents: { id: string; handle: string; name: string }[]
  overrideRoleIds: string[]
}

/**
 * `name`, or the first of `name (2)`, `name (3)`, … that `taken` does not hold, within `max`
 * characters; the pick is added to `taken`. `key` folds a name for the comparison.
 */
function freeName(name: string, taken: Set<string>, max: number, key = (value: string) => value): string {
  let pick = name
  for (let n = 2; taken.has(key(pick)); n++) {
    const suffix = ` (${n})`
    pick = name.slice(0, max - suffix.length) + suffix
  }
  taken.add(key(pick))
  return pick
}

/** As `freeName`, for a handle, whose suffix is bare digits: `designer2`. */
function freeHandle(handle: string, taken: Set<string>): string {
  let pick = handle
  for (let n = 2; taken.has(pick); n++) pick = handle.slice(0, MAX_HANDLE - String(n).length) + n
  taken.add(pick)
  return pick
}

const lower = (value: string) => value.toLowerCase()
const agentScope = (workspaceId: string) => `ws:${workspaceId}`

/**
 * What moving `from` into `to` would change, names already suffixed. Canvases come from memory,
 * where Doop keeps them first; the rest from the database, which it writes through before its
 * mirrors.
 */
async function planAdoption(from: string, to: string): Promise<Plan> {
  const all = store.allCanvases()
  const canvasNames = new Set(all.filter((canvas) => canvas.workspaceId === to).map((canvas) => canvas.name))
  const canvases = all
    .filter((canvas) => canvas.workspaceId === from)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((canvas) => ({ id: canvas.id, name: freeName(canvas.name, canvasNames, MAX_CANVAS_NAME) }))

  const [fromFonts, toFonts, assets, fromAgents, toAgents, fromOverrides, toOverrides] = await Promise.all([
    db.select().from(t.fonts).where(eq(t.fonts.workspaceId, from)),
    db.select().from(t.fonts).where(eq(t.fonts.workspaceId, to)),
    db.select({ id: t.assets.id }).from(t.assets).where(eq(t.assets.workspaceId, from)),
    db
      .select()
      .from(t.customAgents)
      .where(eq(t.customAgents.scope, agentScope(from))),
    db
      .select()
      .from(t.customAgents)
      .where(eq(t.customAgents.scope, agentScope(to))),
    db
      .select()
      .from(t.agentOverrides)
      .where(eq(t.agentOverrides.scope, agentScope(from))),
    db
      .select()
      .from(t.agentOverrides)
      .where(eq(t.agentOverrides.scope, agentScope(to))),
  ])

  /* A family whose face (weight and style) the target already has is renamed whole, so the
     target's family is never overwritten and the moved one stays complete under its new name;
     one with no face in common joins the target's family, as an upload of that face would. */
  const face = (row: { family: string; weight: string; style: string }) =>
    `${row.family.toLowerCase()}\n${row.weight}\n${row.style}`
  const targetFaces = new Set(toFonts.map(face))
  const families = new Set(toFonts.map((row) => lower(row.family)))
  const clashing = new Set(fromFonts.filter((row) => targetFaces.has(face(row))).map((row) => lower(row.family)))
  const renamed = new Map<string, string>()
  for (const family of new Set(fromFonts.map((row) => row.family)))
    if (clashing.has(lower(family))) renamed.set(lower(family), freeName(family, families, 200, lower))
  const fonts = fromFonts.map((row) => ({ id: row.id, family: renamed.get(lower(row.family)) ?? row.family }))

  const handles = new Set(toAgents.map((row) => row.handle))
  const agentNames = new Set(toAgents.map((row) => lower(row.name)))
  const agents = fromAgents
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((row) => ({
      id: row.id,
      handle: freeHandle(row.handle, handles),
      name: freeName(row.name, agentNames, MAX_AGENT_NAME, lower),
    }))

  /* one change per built-in agent per team: the target's own stands */
  const changedInTarget = new Set(toOverrides.map((row) => row.roleId))
  const overrideRoleIds = fromOverrides.map((row) => row.roleId).filter((roleId) => !changedInTarget.has(roleId))

  return { canvases, fonts, assetIds: assets.map((row) => row.id), agents, overrideRoleIds }
}

/** Every row of the plan, in one transaction, and `from` archived in it. */
async function writeAdoption(from: string, to: string, plan: Plan): Promise<void> {
  await db.transaction(async (tx) => {
    for (const canvas of plan.canvases)
      await tx.update(t.canvases).set({ workspaceId: to, name: canvas.name }).where(eq(t.canvases.id, canvas.id))
    for (const font of plan.fonts)
      await tx.update(t.fonts).set({ workspaceId: to, family: font.family }).where(eq(t.fonts.id, font.id))
    if (plan.assetIds.length)
      await tx.update(t.assets).set({ workspaceId: to }).where(inArray(t.assets.id, plan.assetIds))
    for (const agent of plan.agents)
      await tx
        .update(t.customAgents)
        .set({ scope: agentScope(to), handle: agent.handle, name: agent.name })
        .where(eq(t.customAgents.id, agent.id))
    if (plan.overrideRoleIds.length)
      await tx
        .update(t.agentOverrides)
        .set({ scope: agentScope(to) })
        .where(
          and(eq(t.agentOverrides.scope, agentScope(from)), inArray(t.agentOverrides.roleId, plan.overrideRoleIds)),
        )
    await tx.execute(sql`insert into zaboka_archived_workspaces (workspace_id) values (${from}) on conflict do nothing`)
  })
}

/** The committed rows, in memory: canvases through the store (which also saves them again, the
 *  same values), the font and agent mirrors read afresh, and open canvases told their new team. */
async function applyAdoption(from: string, to: string, plan: Plan): Promise<void> {
  for (const moved of plan.canvases) {
    const canvas = store.getCanvas(moved.id)
    if (!canvas) continue
    store.setWorkspace(moved.id, to)
    if (canvas.name !== moved.name) store.renameCanvas(moved.id, moved.name)
  }
  setZabokaWorkspaceArchived(from, true)
  await Promise.all([hydrateFonts(), hydrateCustomAgents()])
  actions.broadcastCustomAgents({ workspaceId: to })
}

/** One adoption at a time, so two racing runs cannot both pick the same suffix. */
let queue: Promise<unknown> = Promise.resolve()

/**
 * Move everything of workspace `from` into `to`, both owned by `userId`. `dryRun` counts and
 * changes nothing. Refuses (404) a `from` that is missing, not this user's or the target itself,
 * and a target not this user's; refuses (409) a `from` that is another Zaboka workspace's scope.
 */
export function adoptWorkspace(options: {
  from: string
  to: string
  userId: string
  dryRun: boolean
}): Promise<AdoptResult> {
  const run = queue.then(() => adopt(options))
  queue = run.catch(() => undefined)
  return run
}

async function adopt({ from, to, userId, dryRun }: Parameters<typeof adoptWorkspace>[0]): Promise<AdoptResult> {
  const source = workspaces.getWorkspace(from)
  const target = workspaces.getWorkspace(to)
  if (!source || !target || from === to || source.ownerId !== userId || target.ownerId !== userId)
    throw new AdoptRefusal(404, 'workspace not found')
  if (isScopeWorkspaceId(from))
    throw new AdoptRefusal(409, 'that workspace is another Zaboka workspace’s: adopt only an old, unscoped one')

  const plan = await planAdoption(from, to)
  if (!dryRun) {
    await writeAdoption(from, to, plan)
    await applyAdoption(from, to, plan)
  }
  return {
    from,
    to,
    dryRun,
    moved: {
      canvases: plan.canvases.length,
      fonts: plan.fonts.length,
      assets: plan.assetIds.length,
      agents: plan.agents.length,
      agentOverrides: plan.overrideRoleIds.length,
    },
  }
}
