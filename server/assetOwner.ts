import { assetHome } from './assets.ts'
import { isCurrentAvatar } from './avatars.ts'
import { getWorkspace, isWorkspaceMember, workspaceIdsFor } from './workspaces.ts'
import { outsideZabokaScope } from '../zaboka/workspaceScope.ts'

/**
 * Owner lookup for a file `/a/<id>.<ext>` serves (GET /api/assets/:id/owner):
 * the canvas it was uploaded to, or, for one stored without a canvas, the
 * workspace it belongs to. Anything the caller may not see, and anything whose
 * workspace cannot be told for certain, is undefined: the route's 404.
 */
export type AssetOwner = { projectId: string } | { workspaceId: string }

export async function assetOwner(
  assetId: string,
  callerId: string,
  viewableCanvasId: (canvasId: string) => string | undefined,
): Promise<AssetOwner | undefined> {
  const home = await assetHome(assetId)
  if (!home) return undefined
  /* a canvas asset answers by its canvas alone, never by a workspace */
  if (home.canvasId) {
    const projectId = viewableCanvasId(home.canvasId)
    return projectId ? { projectId } : undefined
  }
  const workspaceId = await canvaslessWorkspaceId(assetId, home, callerId)
  return workspaceId ? { workspaceId } : undefined
}

/** A library font names its library's workspace, the one recorded on the
 *  file when it was uploaded, so it still answers once the font has left the
 *  library (a frame may load it yet). A profile photo names the
 *  one workspace its owner shares with the caller (the request's Zaboka scope
 *  when it has one); none, or several, is no answer. */
async function canvaslessWorkspaceId(
  assetId: string,
  home: { ownerId: string | null; workspaceId: string | null; ext: string },
  callerId: string,
): Promise<string | undefined> {
  if (home.workspaceId) return visibleWorkspace(home.workspaceId, callerId) ? home.workspaceId : undefined
  if (!home.ownerId || !(await isCurrentAvatar(home.ownerId, assetId, home.ext))) return undefined
  const shared = workspaceIdsFor(home.ownerId).filter((id) => visibleWorkspace(id, callerId))
  return shared.length === 1 ? shared[0] : undefined
}

/** May the caller see this workspace, as GET /api/workspaces/:id decides it,
 *  and is it inside the request's Zaboka scope (zaboka/WORKSPACES.md)? */
function visibleWorkspace(workspaceId: string, callerId: string): boolean {
  return !!getWorkspace(workspaceId) && isWorkspaceMember(workspaceId, callerId) && !outsideZabokaScope({ workspaceId })
}
