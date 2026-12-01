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

| Who                        | How                                                                                          |
| -------------------------- | -------------------------------------------------------------------------------------------- |
| HTTP, REST, WebSocket      | header `X-Zaboka-Workspace: <id>`                                                            |
| The Design window (iframe) | `?zaboka-workspace=<id>` on the first URL. The door stores it in a cookie and redirects      |
| MCP agents                 | `http://127.0.0.1:4410/mcp/w/<id>`. The door rewrites it to `/mcp`. Plain `/mcp` still works |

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

Every answer to a scoped request carries `X-Zaboka-Workspace-Scope: <Doop workspace id>`, and so
does the WebSocket handshake. If a scoped answer lacks it, the door refuses it with `502`
("Start Doop with ZABOKA_WORKSPACES=true"), and it closes such a WebSocket before it opens. A Doop
started without the flag therefore fails closed for scoped callers instead of answering unscoped.

**Precedence.** The `/mcp/w/<id>` path wins over any header or cookie, so an agent cannot widen its
own scope. Otherwise the header wins, and a cookie that disagrees with it is refused. The door's
injected agent key adds no rights: an MCP call that uses it is held to the scope like any other.

**Unscoped requests.** Requests that name no workspace work exactly as before and see every canvas
the account can reach. Until Zaboka always sends a scope, this is the gap: a plain `/mcp` agent, or a
Design window opened without `?zaboka-workspace=`, sees everything.

## Moving existing canvases into a scope

    node zaboka/assign-workspace.mjs <zabokaWorkspaceId> [--name Personal] [--dry-run] [--door http://127.0.0.1:4410]

This moves every canvas the local account owns that is in no workspace into the scope's Doop
workspace, and prints what it moved (or would move, with `--dry-run`). It deletes nothing, and a
second run finds nothing left to move. It goes through the door, so the door must be running. It
calls `POST /api/zaboka/assign-workspace` with `{ dryRun }` and the scope headers. Canvases with no
owner, and canvases already in another workspace, are left where they are.

## Where it sits

The checks sit where Doop already decides access, so no route needs its own check. The request's
scope rides an `AsyncLocalStorage`.

- `zaboka/workspaceScope.ts` handles the header, the mapping and the scope itself. It is pure, so
  `access.ts` and `workspaces.ts` can import it.
- `zaboka/workspaceScopeRoutes.ts` holds the request middleware, the `/api` gate, creating the
  workspace on first sight, and the move endpoint.
- `zaboka/door.mjs` handles the path rewrite, the cookie handoff, header precedence and refusing
  unconfirmed answers.

The seams in upstream files are each marked `Zaboka seam`:

| File                   | Seam                                                                                                                                                                                                                                                                                                            |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server/access.ts`     | `canvasRole`, `guestCanvasRole`, `hasDurableCanvasAccess` and `canManageCanvas` give nothing for a canvas outside the scope                                                                                                                                                                                     |
| `server/workspaces.ts` | `canvasesFor` drops canvases outside the scope. `createWorkspace` takes an optional id                                                                                                                                                                                                                          |
| `server/index.ts`      | mounts the middleware after the work budget and again after `express.json`, and the `/api` gate after the session gate. `requireCanvas` and the room's join treat a hidden canvas as missing. Create and duplicate use the scope. The WebSocket handshake confirms the scope, and each socket message enters it |
| `server/mcp.ts`        | `create_canvas` creates in the scope                                                                                                                                                                                                                                                                            |
| `server/env.ts`        | `ZABOKA_WORKSPACES` (default off), also listed in `.env.example`                                                                                                                                                                                                                                                |

A scope stays open only while its request or socket is open. A timer or job started inside a
request inherits the context but is not scoped once the answer has gone, so background work runs
as it always has.

Tests: `tests/zabokaWorkspacesHttp.test.ts` runs a real server and the real door. It covers two
scopes over REST, the room and MCP, the door's path, cookie and fail-closed handling, the move
script, unscoped requests, and a server without the flag.

## Limits

- **One cookie per browser.** Two Design windows in one browser session with different scopes
  share a single `zaboka-workspace` cookie, so the last one opened wins for both. Zaboka's Design
  window should open one workspace at a time, or use separate browser sessions.
- **SameSite.** The cookie is `SameSite=Lax`. If Zaboka frames the door from another site (not
  `127.0.0.1` or the same tailnet host), the browser may not send it. The page then falls back to
  unscoped, or is refused if Zaboka also sends a header.
- **Public by id.** `/i/<frameId>` images and `/a/` assets are public by id, as upstream. Knowing
  an id from another workspace still shows its picture. Nothing lists those ids across scopes.
- **Some 403s.** Routes that take a canvas id in the body rather than the path still refuse
  out-of-scope canvases, through `canvasRole`, but may answer `403` instead of `404`.
- **The resident agent** (Doop's own agent) runs in the background, unscoped. In Zaboka the Design
  agent comes from Zaboka, so this matters only if Doop's agent connections are switched back on.
- **No retraction.** A Zaboka workspace that is deleted leaves its Doop workspace and canvases in
  place. Nothing is deleted automatically.
