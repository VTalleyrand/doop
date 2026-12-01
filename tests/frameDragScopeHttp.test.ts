import { afterAll, beforeAll, expect, it } from 'vitest'
import WebSocket from 'ws'
import { Client, startServer, type Server } from './harness.ts'

/* A room relays `frame:drag` only for a frame of the canvas the socket
   joined: another canvas's frame, or an unknown one, is dropped. */

let server: Server
let owner: Client
let canvasA: string
let canvasB: string
let frameA: string
let frameB: string

type RoomMessage = { type: string; [key: string]: unknown }

/** An open room connection that records everything the server sends. */
class Room {
  readonly messages: RoomMessage[] = []
  private constructor(private ws: WebSocket) {
    ws.on('message', (raw) => this.messages.push(JSON.parse(String(raw)) as RoomMessage))
    ws.on('error', () => {})
  }

  static join(client: Client, canvasId: string): Promise<Room> {
    const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: client.header() } })
    const room = new Room(ws)
    ws.on('open', () =>
      ws.send(JSON.stringify({ type: 'join', canvasId, clientId: `t-${Math.random()}`, name: 't', kind: 'user' })),
    )
    return room.waitFor((m) => m.type === 'init').then(() => room)
  }

  send(message: RoomMessage) {
    this.ws.send(JSON.stringify(message))
  }

  async waitFor(match: (m: RoomMessage) => boolean, ms = 4000): Promise<RoomMessage> {
    const deadline = Date.now() + ms
    for (;;) {
      const found = this.messages.find(match)
      if (found) return found
      if (Date.now() > deadline) throw new Error('timed out waiting for a room message')
      await new Promise((r) => setTimeout(r, 20))
    }
  }

  close() {
    this.ws.close()
  }
}

const drag = (frameId: string, x: number) => ({ type: 'frame:drag', frameId, x, y: 1, width: 10, height: 10 })

beforeAll(async () => {
  server = await startServer()
  owner = new Client(server)
  await owner.signUp('drag-owner@test.dev', 'Drag Owner')
  canvasA = (await (await owner.post('/api/canvases', { name: 'A' })).json()).id
  canvasB = (await (await owner.post('/api/canvases', { name: 'B' })).json()).id
  frameA = (await (await owner.post(`/api/canvases/${canvasA}/frames`, { name: 'In A' })).json()).id
  frameB = (await (await owner.post(`/api/canvases/${canvasB}/frames`, { name: 'In B' })).json()).id
}, 60_000)

afterAll(() => server?.stop())

it('drops a drag of another canvas’s frame or an unknown frame, and relays its own', async () => {
  const watcherA = await Room.join(owner, canvasA)
  const watcherB = await Room.join(owner, canvasB)
  const dragger = await Room.join(owner, canvasB)
  try {
    dragger.send(drag(frameA, 111))
    dragger.send(drag('no-such-frame', 222))
    dragger.send(drag(frameB, 333))
    /* sent last: once it arrives the two before it would have too */
    await watcherB.waitFor((m) => m.type === 'frame:drag' && m.x === 333)
    expect(watcherB.messages.filter((m) => m.type === 'frame:drag').map((m) => m.frameId)).toEqual([frameB])
    expect(watcherA.messages.some((m) => m.type === 'frame:drag')).toBe(false)
  } finally {
    watcherA.close()
    watcherB.close()
    dragger.close()
  }

  const frames = (await (await owner.get(`/api/canvases/${canvasA}`)).json()).frames as { id: string; x: number }[]
  expect(frames.find((f) => f.id === frameA)?.x).not.toBe(111)
})
