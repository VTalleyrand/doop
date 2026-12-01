#!/usr/bin/env node
// Files the local account's canvases that are in no workspace under one Zaboka workspace
// (zaboka/WORKSPACES.md). Run it once per Mac mini, after Doop runs with ZABOKA_WORKSPACES=true:
//
//   node zaboka/assign-workspace.mjs <zabokaWorkspaceId> [--name Personal] [--dry-run] [--door http://127.0.0.1:4410]
//
// It goes through the door, as Zaboka does, so it acts as the local account and is held to the
// scope like any other request. Nothing is deleted, and a second run finds nothing left to move.
const USAGE =
  'usage: node zaboka/assign-workspace.mjs <zabokaWorkspaceId> [--name <display name>] [--dry-run] [--door <url>]'

function parse(argv) {
  const options = { dryRun: false, door: 'http://127.0.0.1:4410' }
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at]
    if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--name' || arg === '--door') {
      const value = argv[++at]
      if (!value) throw new Error(`${arg} needs a value`)
      options[arg.slice(2)] = value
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

const headers = {
  'content-type': 'application/json',
  'x-zaboka-workspace': options.id,
  ...(options.name ? { 'x-zaboka-workspace-name': encodeURIComponent(options.name) } : {}),
}
let answer
try {
  answer = await fetch(new URL('/api/zaboka/assign-workspace', options.door), {
    method: 'POST',
    headers,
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
const where = `"${result.workspaceName ?? result.workspaceId}" (${result.workspaceId})`
if (!result.moved.length) console.log(`nothing to move: every canvas of this account is already in a workspace`)
else {
  console.log(`${result.dryRun ? 'would move' : 'moved'} ${result.moved.length} canvas(es) into ${where}:`)
  for (const canvas of result.moved) console.log(`  ${canvas.id}  ${canvas.name}`)
}
