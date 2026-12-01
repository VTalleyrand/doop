# Zaboka workspaces in Doop

Each Zaboka workspace has one Doop workspace. A request that names a Zaboka workspace lists,
creates, copies, opens and edits only that workspace's canvases. This covers the web app, REST, the
room (WebSocket) and MCP. Everything else in Doop runs as before. All of the local account's work
goes through one Doop account (the door's, see [README.md](README.md)), so Doop's account
permissions cannot keep two Zaboka workspaces apart. The scope does that.

The feature is off unless Doop runs with `ZABOKA_WORKSPACES=true`. `deploy.mjs` sets it for the
live service. An upstream deployment never sees any of this.

## The contract

**Naming the workspace.** The Zaboka workspace id is opaque to Doop but must be 1-200 characters
from `A-Z a-z 0-9 . _ ~ : @ -`, so the same id works in a header, a path and a cookie. A request
names it in one of three ways:

| Who                        | How                                                                                                                     |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| HTTP, REST, WebSocket      | header `X-Zaboka-Workspace: <id>`                                                                                       |
| The Design window (iframe) | `?zaboka-workspace=<id>` on the first URL. The door stores it in a cookie and redirects                                 |
| MCP agents                 | `http://127.0.0.1:4410/mcp/w/<id>`. The door rewrites it to `/mcp`. Plain `/mcp` works only with the require switch off |

An optional display name rides along as `X-Zaboka-Workspace-Name`, or as `?zaboka-workspace-name=`
next to the id. Percent-encode it when it is not ASCII. Doop decodes it, drops control characters
and keeps 80 characters. When a later request sends a different name, the workspace is renamed.

The iframe handoff sets two cookies, `zaboka-workspace` and `zaboka-workspace-name`
(`Path=/; HttpOnly; SameSite=Lax`), then answers `302` to the same address without the two
parameters. Combined with `?zaboka-theme=`, it answers the theme page instead, which sets the same
cookies. Every later request from that page, its WebSocket included, carries the cookie, and the
door turns the cookie back into the header.

**Mapping.** The Doop workspace id is derived from the Zaboka id:
`zaboka-` + the first 16 characters of base64url(SHA-256(id)). The first scoped request creates it,
owned by the account that sent the request, with the name it sent (else `Zaboka <id>`). The mapping
is the workspace's own row in Doop's database, so there is no second store to lose or keep in step.
Creating it skips the billing check: locally, billing is off.

**Scoped behaviour.** On a scoped request:

- `GET /api/canvases`, MCP `list_canvases` and Home's activity list only that workspace's canvases.
- `POST /api/canvases`, `POST /api/canvases/:id/duplicate` and MCP `create_canvas` always create in
  that workspace. They ignore any `workspaceId` / `workspace_id` they are given.
- A canvas outside the workspace gets the same answer as a canvas that does not exist. That covers:
  - REST: `404` with the same body, for the canvas and everything under it, and for frames,
    comments, tasks and feedback by id;
  - the room: close code `4404`;
  - MCP: the tool's usual "no canvas" or "no frame" error.

  The duplicate source and `PUT /api/canvases/:id/workspace` are covered too. A canvas cannot be
  moved out of the scope: that answers `400`.

- Personal canvases (in no workspace) are outside every scope.
- `GET /api/workspaces` lists only that workspace. Every other workspace id, by path or by
  `?workspace=`, is `404`.
- Admin, Community and Automations are `404`. They reach past one workspace, and local Design does
  not use them.
- A malformed id is `400`, not ignored. A header and a cookie that name different workspaces get
  `400` from the door.
- An account that is not a member of the workspace gets `404` for everything, and `create_canvas`
  refuses. Sending the header never adds anyone to a workspace.
- Ids in a body or query answer as the path's canvas does: a frame, component, comment or canvas
  id from another workspace gets byte for byte the answer a missing id gets. That covers references,
  the flow start, stacking, components from a frame or another canvas, comment anchors, PDF export's
  `frames` and live activities. Some of those answers are `403` for a missing id too (the import
  route, live activities); hidden ones match them.
- The desktop runner's `/api/local-agent/poll`, `/finish` and `/stop` are `404`: its runs carry
  their canvas inside the run, for the whole account, so a scope cannot narrow them.

Every answer to a scoped request carries `X-Zaboka-Workspace-Scope: <Doop workspace id>`, and so
does the WebSocket handshake. If a scoped answer lacks it, the door refuses it with `502`
("Start Doop with ZABOKA_WORKSPACES=true"), and it closes such a WebSocket before it opens. A Doop
started without the flag therefore fails closed for scoped callers instead of answering unscoped.

**Precedence.** The `/mcp/w/<id>` path wins over any header or cookie, so an agent cannot widen its
own scope. Otherwise the header wins, and a cookie that disagrees with it is refused. The door's
injected agent key adds no rights: an MCP call that uses it is held to the scope like any other.

**Unscoped requests.** Doop itself answers a request that names no workspace exactly as before:
it sees every canvas the account can reach, except an archived workspace's (below). On the live
door they never get that far, since the door requires a workspace (next section).

## Requiring a workspace

With `ZABOKA_REQUIRE_WORKSPACE=true` on the door, every request must name a Zaboka workspace. One
that names none gets `403` `{ "error": "zaboka_workspace_required", "message": ... }` from the
door, before Doop sees it, and so does a WebSocket upgrade. What names no canvas stays open:
`/healthz`, `/.well-known/` (OAuth metadata), the built app's files (`/assets/`, top-level files
such as `/favicon.ico`), the public `/i/`, `/a/`, `/bg/`, `/icons/`, `/photos/` routes, and
`/u/<token>`, where an agent curls the file an `upload_asset` or `upload_font` ticket is for (the
single-use ticket was minted by a call already held to its workspace and carries its canvas).

The door's switch is off by default. `deploy.mjs` turns it on for the live door
(`REQUIRE_WORKSPACE = 'true'`), since Zaboka now names its workspace on every request (see
"Framing" below). Its health check names a throwaway workspace, `doop-deploy-health`, in the
header; none of its checks creates it. To let unscoped callers in again, set `REQUIRE_WORKSPACE`
to `'false'` and deploy: off, the door behaves exactly as before.

A browser opening the door directly (Tailscale Serve, a bookmark) must carry
`?zaboka-workspace=<id>` on its first URL, or it is refused.

## Archiving a workspace

    node zaboka/archive-workspace.mjs <zabokaWorkspaceId> [--unarchive] [--dry-run] [--door http://127.0.0.1:4410]

When a Zaboka workspace is deleted, its designs should go out of sight without being deleted.
Archiving does that:

- The Doop workspace and every canvas in it are hidden from every request, scoped or not, with the
  same answer a missing one gets: REST `404`, room `4404`, MCP's "no canvas", and left out of
  `GET /api/workspaces` and every list. Open rooms on its canvases close with `4403`.
- A request scoped to the archived workspace gets `410`
  `{ "error": "zaboka_workspace_archived", "message": ... }`, MCP included, instead of creating
  the workspace again. Only archive and unarchive answer.
- Nothing is deleted. Unarchiving shows the workspace and its canvases exactly as they were.

The script calls the two endpoints through the door, as Zaboka would:

    POST /api/zaboka/archive-workspace     X-Zaboka-Workspace: <id>   { "dryRun": false }
    POST /api/zaboka/unarchive-workspace   X-Zaboka-Workspace: <id>   { "dryRun": false }

Both answer `{ workspaceId, workspaceName, dryRun, archived, changed, canvases: [{ id, name }] }`.
`dryRun: true` reports what would change and changes nothing. Running either twice is harmless:
the second answers `changed: false`. Only the workspace's owner or an admin may call them; anyone
else, and a workspace Doop never saw, gets `404` `workspace not found`. Neither creates a workspace.

The flag lives in a table of its own, `zaboka_archived_workspaces (workspace_id, archived_at)`,
which Doop creates at boot if it is missing (not an upstream migration), and is read into memory
then. Zaboka calls archive after it deletes a workspace, retrying while Doop is down, and treats
`404` (a workspace Doop never saw) as done.

## Framing

The page handoff relies on the `SameSite=Lax` cookie, so a real Chrome checks it
(`tests/zabokaFramedBrowser.test.ts`). A parent page iframes the door with
`?zaboka-workspace=<id>`, and the door requires a workspace:

- **Same-site parent** (`http://127.0.0.1:<another port>`, the door's own site): it works. The
  cookie is set and every request the app makes afterwards carries it. Every API call comes back
  with `X-Zaboka-Workspace-Scope`. The app's WebSocket is let through with the scope confirmed in
  its handshake, and joins the canvas. A canvas from another workspace is `404` over REST and
  `4404` in the room.
- **Cross-site parent** (`http://localhost:<port>` framing `127.0.0.1`): it fails, as expected.
  Chrome does not keep a Lax cookie set inside a cross-site frame. Every request after the handoff
  names no workspace, and the door refuses it with `zaboka_workspace_required`. Without the switch
  it would silently answer unscoped.

`SameSite=None; Secure` would fix the cross-site case only over HTTPS, and the door is plain HTTP on
loopback, so the cookie stays `Lax`.

Zaboka does not frame Doop. Its Design window is an Electron view whose requests go through
Zaboka's own forwarder (Zaboka's `packages/zaboka-design`), which drops `Set-Cookie`, so the cookie
plays no part there. Instead Zaboka names the workspace itself:

1. The forwarder adds `X-Zaboka-Workspace: <id>` and `X-Zaboka-Workspace-Name` (percent-encoded)
   to every request it forwards, WebSocket upgrades included, and never passes on a copy the page
   sent. A header needs no cookie and no SameSite rule, and it wins over any cookie. The window's
   first URL also carries `?zaboka-workspace=<id>` beside `?zaboka-theme=`.
2. Its saved MCP registration still reads `http://127.0.0.1:4410/mcp`; Zaboka rewrites it to
   `/mcp/w/<id>` when it hands it to an agent, so every agent call names its workspace.
3. Design opens the Doop workspace Doop derives (`GET /api/workspaces/<derived id>`, which makes it).
4. Zaboka calls `POST /api/zaboka/archive-workspace` after a workspace is deleted (above).

`tests/zabokaWorkspacesHttp.test.ts` sends these exact shapes through a door that requires a
workspace.

## Moving existing canvases into a scope

    node zaboka/assign-workspace.mjs <zabokaWorkspaceId> [--name Personal] [--dry-run] [--door http://127.0.0.1:4410]

This moves every canvas the local account owns that is in no workspace into the scope's Doop
workspace, and prints what it moved (or would move, with `--dry-run`). It deletes nothing, and a
second run finds nothing left to move. It goes through the door, so the door must be running. It
calls `POST /api/zaboka/assign-workspace` with `{ dryRun }` and the scope headers. Canvases with no
owner, and canvases already in another workspace, are left where they are.

## Adopting an old workspace

    POST /api/zaboka/adopt-workspace   X-Zaboka-Workspace: <id>   { "from": "<old Doop workspace id>", "dryRun": false }

Zaboka's Design used to make a Doop workspace of its own for each Zaboka workspace. The scope's
derived workspace is now the only one, so this moves everything of such an old workspace into it,
then archives the old one. It answers
`{ from, to, dryRun, moved: { canvases, fonts, assets, agents, agentOverrides } }`, `to` being the
scope's Doop workspace. `dryRun: true` counts and changes nothing.

- **Who.** The header names the target; without one the answer is `400`. Both workspaces must be
  owned by the caller (the door's local account). A `from` that is missing, someone else's, or the
  target itself is `404` `workspace not found`, the answer any workspace the caller cannot see
  gets. A `from` that is itself a scope (a `zaboka-` id) is `409`: one Zaboka workspace's designs
  are not merged into another's this way.
- **What moves.** Every canvas of `from` (frames, comments, tasks, versions, components, tokens
  and everything else keyed to a canvas follow it); the font library's rows, with their asset ids,
  so a frame that loads a face keeps loading the same file; the asset rows the workspace holds
  rather than a canvas (library font files, `assets.workspace_id`); custom agents; and changes to
  the built-in agents (`agent_overrides`). Profile photos belong to an account, not a workspace,
  and stay as they are. Workspace members, invites and settings stay with `from`.
- **Nothing is overwritten.** A canvas named like one already in the target becomes `Name (2)`. A
  font family with a face (weight and style) the target already has is renamed whole,
  `Brand Sans (2)`; a family with no face in common joins the target's family. A custom agent
  whose handle or name is taken becomes `critic2` / `Critic (2)`. A built-in agent the target has
  already changed keeps the target's change, and the old change stays with the archived `from`.
- **One transaction.** Every row moves in one database transaction, `from` archived in it too
  (see "Archiving a workspace"); Doop's memory follows once it has committed, and open canvases are
  sent their new team. Adoptions run one at a time.
- **Idempotent.** A second run finds `from` empty and answers the same shape with zero counts.
  Nothing is deleted: `from` is archived, so unarchiving it would show an empty workspace.

Limits: a moved frame's CSS still names a family by its old name and carries its own
`@font-face` rules, so it keeps rendering the moved file; a later write of that frame may also add
the target's face of that family name. A moved custom agent whose handle was suffixed no longer
answers to the old `@handle` on the moved canvases. A team may end up with more than the 20 custom
agents a team can create; nothing is removed, but no more can be added until some are. The
endpoint is called directly; there is no script for it.

## Where it sits

The checks sit where Doop already decides access, so no route needs its own check. The request's
scope rides an `AsyncLocalStorage`.

- `zaboka/workspaceScope.ts` handles the header, the mapping and the scope itself. It is pure, so
  `access.ts` and `workspaces.ts` can import it.
- `zaboka/workspaceScopeRoutes.ts` holds the request middleware, the `/api` gate, creating the
  workspace on first sight, the move and adopt endpoints, and archiving.
- `zaboka/adoptWorkspace.ts` plans and makes an adoption (above).
- `zaboka/door.mjs` handles the path rewrite, the cookie handoff, header precedence, refusing
  unconfirmed answers, and requiring a workspace when switched on.

The seams in upstream files are each marked `Zaboka seam`:

| File                   | Seam                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server/access.ts`     | `canvasRole`, `guestCanvasRole`, `hasDurableCanvasAccess` and `canManageCanvas` give nothing for a canvas outside the scope or in an archived workspace                                                                                                                                                                                                                               |
| `server/workspaces.ts` | `canvasesFor` drops canvases outside the scope. `listFor` and `requireWorkspace` leave out an archived workspace. `createWorkspace` takes an optional id                                                                                                                                                                                                                              |
| `server/index.ts`      | mounts the middleware after the work budget and again after `express.json`, and the `/api` gate after the session gate. `requireCanvas` and the room's join treat a hidden canvas as missing. Create and duplicate use the scope. The WebSocket handshake confirms the scope, and each socket message enters it. Boot reads the archived workspaces, and archiving closes their rooms |
| `server/mcp.ts`        | `create_canvas` creates in the scope                                                                                                                                                                                                                                                                                                                                                  |
| `server/env.ts`        | `ZABOKA_WORKSPACES` (default off), also listed in `.env.example`                                                                                                                                                                                                                                                                                                                      |

A scope stays open only while its request or socket is open. A timer or job started inside a
request inherits the context but is not scoped once the answer has gone, so background work runs
as it always has.

Tests: `tests/zabokaWorkspacesHttp.test.ts` runs a real server and the real door. It covers two
scopes over REST, the room and MCP, ids from another workspace in a body or query, the door's path,
cookie and fail-closed handling, the require switch (with the request shapes Zaboka sends and the
deploy health check), archiving and unarchiving, adopting an old workspace (refusals, dry run, the
move, a rerun and a restart), the move and archive scripts, unscoped requests, and a server without
the flag. `tests/zabokaFramedBrowser.test.ts`
frames the door in Chrome (see "Framing"). `tests/zabokaDoor.ts` starts the door for both.

## Limits

- **One cookie per browser.** Two Design windows in one browser session with different scopes
  share a single `zaboka-workspace` cookie, so the last one opened wins for both. Zaboka's Design
  window should open one workspace at a time, or use separate browser sessions.
- **Public by id.** `/i/<frameId>` images and `/a/` assets are public by id, as upstream. Knowing
  an id from another workspace still shows its picture. Nothing lists those ids across scopes.
- **The resident agent** (Doop's own agent) runs in the background, unscoped. In Zaboka the Design
  agent comes from Zaboka, so this matters only if Doop's agent connections are switched back on.
- **Cross-site framing.** A page from another site that frames the door loses the workspace (see
  "Framing"). The header from Zaboka's forwarder does not depend on cookies.
- **Archived, but public by id.** An archived canvas's `/i/` images and `/a/` assets still load
  for anyone who has the id, like any other canvas's. Background work already running on its canvases
  (a resident run, a queued render) finishes unscoped.
