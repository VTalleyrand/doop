import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { freePort } from './harness.ts'

/* The Zaboka door (zaboka/door.mjs) in front of a test Doop, signed in as one account, as the
   Mac mini runs it. Used by the workspace-scope tests over HTTP and in a browser. */

const DOOR = path.resolve(import.meta.dirname, '../zaboka/door.mjs')

export interface Door {
  port: number
  base: string
  /** where the door keeps the account it signs in as and the agent key */
  secrets: string
  stop(): void
}

export async function startDoor(options: {
  doopPort: number
  email: string
  password: string
  agentKey: string
  requireWorkspace?: boolean
  port?: number
}): Promise<Door> {
  const secrets = mkdtempSync(path.join(tmpdir(), 'doop-door-'))
  writeFileSync(
    path.join(secrets, 'account.json'),
    JSON.stringify({ email: options.email, password: options.password }),
  )
  writeFileSync(path.join(secrets, 'agent-key'), options.agentKey)
  const port = options.port ?? (await freePort())
  const base = `http://127.0.0.1:${port}`
  const child = spawn(process.execPath, [DOOR], {
    env: {
      ...process.env,
      DOOP_DOOR_SECRETS: secrets,
      DOOR_PORT: String(port),
      DOOP_PORT: String(options.doopPort),
      ZABOKA_REQUIRE_WORKSPACE: options.requireWorkspace ? 'true' : 'false',
    },
    stdio: 'ignore',
  })
  const stop = () => {
    child.kill()
    rmSync(secrets, { recursive: true, force: true })
  }
  /* open once it has signed in; /api/auth is answered in any scope and makes no workspace */
  const until = Date.now() + 20_000
  for (;;) {
    const session = await fetch(`${base}/api/auth/get-session`, { headers: { 'x-zaboka-workspace': 'door-ready' } })
      .then((r) => r.json() as Promise<{ session?: unknown } | null>)
      .catch(() => null)
    if (session?.session) return { port, base, secrets, stop }
    if (Date.now() > until) {
      stop()
      throw new Error('the door did not open')
    }
    await new Promise((done) => setTimeout(done, 100))
  }
}
