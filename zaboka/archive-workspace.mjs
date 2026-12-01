#!/usr/bin/env node
// Archives a Zaboka workspace's designs in Doop, or brings them back (zaboka/WORKSPACES.md).
// Archived, the workspace and every canvas in it are hidden from every request, scoped or not,
// and a request scoped to it is refused with 410 instead of making it again. Nothing is deleted:
// --unarchive shows everything as it was.
//
//   node zaboka/archive-workspace.mjs <zabokaWorkspaceId> [--unarchive] [--dry-run] [--door http://127.0.0.1:4410]
//
// It goes through the door, as Zaboka does, so it acts as the local account, which must own or
// administer the workspace. A workspace Doop never saw is reported as not found and not made.
const USAGE = 'usage: node zaboka/archive-workspace.mjs <zabokaWorkspaceId> [--unarchive] [--dry-run] [--door <url>]'

function parse(argv) {
  const options = { dryRun: false, unarchive: false, door: 'http://127.0.0.1:4410' }
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at]
    if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--unarchive') options.unarchive = true
    else if (arg === '--door') {
      const value = argv[++at]
      if (!value) throw new Error(`${arg} needs a value`)
      options.door = value
    } else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`)
    else if (options.id) throw new Error('give one Zaboka workspace id')
    else options.id = arg
  }
  if (!options.id) throw new Error('give the Zaboka workspace id')
  if (!/^[A-Za-z0-9._~:@-]{1,200}$/.test(options.id))
    throw new Error('the Zaboka workspace id must be letters, digits and . _ ~ : @ -')
  return options
}

let options
try {
  options = parse(process.argv.slice(2))
} catch (error) {
  console.error(`${error.message}\n${USAGE}`)
  process.exit(2)
}

const action = options.unarchive ? 'unarchive' : 'archive'
let answer
try {
  answer = await fetch(new URL(`/api/zaboka/${action}-workspace`, options.door), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-zaboka-workspace': options.id },
    body: JSON.stringify({ dryRun: options.dryRun }),
  })
} catch (error) {
  console.error(`could not reach the door at ${options.door}: ${error.cause?.code ?? error.message}`)
  process.exit(1)
}
if (!answer.ok || !answer.headers.get('x-zaboka-workspace-scope')) {
  const words = await answer.text().catch(() => '')
  console.error(`Doop refused (${answer.status}): ${words.slice(0, 300) || 'no reason given'}`)
  process.exit(1)
}
const result = await answer.json()
const where = `"${result.workspaceName}" (${result.workspaceId}) with ${result.canvases.length} canvas(es)`
const done = options.unarchive ? 'unarchived' : 'archived'
if (!result.changed) console.log(`already ${done}: ${where}`)
else console.log(`${result.dryRun ? `would be ${done}` : done}: ${where}`)
for (const canvas of result.canvases) console.log(`  ${canvas.id}  ${canvas.name}`)
