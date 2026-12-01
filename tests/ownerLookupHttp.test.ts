import { afterAll, beforeAll, expect, it } from 'vitest'
import type { AgentTask, Canvas, TaskFeedback } from '../shared/types'
import { Client, startServer, type Server } from './harness.ts'

/* Owner lookups: GET /api/tasks/:id, /api/feedback/:id, /api/assets/:id/owner
   and /api/images/:id/owner say which canvas an id belongs to, and answer a canvas the caller cannot see like a missing id. */

let server: Server
let owner: Client
let stranger: Client
let canvas: Canvas
let task: AgentTask
let feedback: TaskFeedback
let assetId: string
let frameId: string

beforeAll(async () => {
  server = await startServer({ RESIDENT_TASK_LIMIT: '10' })
  owner = new Client(server)
  await owner.signUp('lookup-owner@test.dev', 'Lookup Owner')
  stranger = new Client(server)
  await stranger.signUp('lookup-stranger@test.dev', 'Lookup Stranger')

  canvas = await (await owner.post('/api/canvases', { name: 'Lookups' })).json()
  const card = await owner.post(`/api/canvases/${canvas.id}/cards`, { title: 'make a hero' })
  expect(card.status).toBe(200)
  task = await card.json()
  const left = await owner.post(`/api/tasks/${task.id}/feedback`, { text: 'bigger headline' })
  expect(left.status).toBe(200)
  feedback = await left.json()

  const png = Buffer.alloc(64)
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const uploaded = await owner.req(`/api/canvases/${canvas.id}/assets`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: new Uint8Array(png),
  })
  expect(uploaded.status).toBe(200)
  assetId = /\/a\/([^.]+)\./.exec(((await uploaded.json()) as { url: string }).url)![1]!
  frameId = (await (await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Hero' })).json()).id
}, 60_000)

afterAll(() => server?.stop())

it('names the canvas a task belongs to', async () => {
  const res = await owner.get(`/api/tasks/${task.id}`)
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ id: task.id, canvasId: canvas.id })
})

it('names the task and canvas a feedback item belongs to', async () => {
  const res = await owner.get(`/api/feedback/${feedback.id}`)
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ id: feedback.id, taskId: task.id, canvasId: canvas.id })
})

it('names the canvas an uploaded asset belongs to', async () => {
  const res = await owner.get(`/api/assets/${assetId}/owner`)
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ projectId: canvas.id })
})

it('names the canvas a frame image belongs to', async () => {
  const res = await owner.get(`/api/images/${frameId}/owner`)
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ projectId: canvas.id })
})

it('answers an unknown id with 404', async () => {
  expect((await owner.get('/api/tasks/no-such-task')).status).toBe(404)
  expect((await owner.get('/api/feedback/no-such-feedback')).status).toBe(404)
  expect((await owner.get('/api/assets/no-such-asset/owner')).status).toBe(404)
  expect((await owner.get('/api/images/no-such-frame/owner')).status).toBe(404)
})

it('answers an asset or image on a canvas the caller cannot see with the same 404', async () => {
  for (const [hiddenPath, missingPath] of [
    [`/api/assets/${assetId}/owner`, '/api/assets/no-such-asset/owner'],
    [`/api/images/${frameId}/owner`, '/api/images/no-such-frame/owner'],
  ] as const) {
    const hidden = await stranger.get(hiddenPath)
    const missing = await stranger.get(missingPath)
    expect(hidden.status).toBe(404)
    expect(await hidden.json()).toEqual(await missing.json())
  }
})

it('answers an id on a canvas the caller cannot see with the same 404', async () => {
  const task404 = await stranger.get(`/api/tasks/${task.id}`)
  const missing = await stranger.get('/api/tasks/no-such-task')
  expect(task404.status).toBe(404)
  expect(await task404.json()).toEqual(await missing.json())

  const feedback404 = await stranger.get(`/api/feedback/${feedback.id}`)
  const missingFeedback = await stranger.get('/api/feedback/no-such-feedback')
  expect(feedback404.status).toBe(404)
  expect(await feedback404.json()).toEqual(await missingFeedback.json())
})

it('rejects a signed-out caller like the neighbouring routes', async () => {
  const anonymous = new Client(server)
  expect((await anonymous.get(`/api/tasks/${task.id}`)).status).toBe(401)
  expect((await anonymous.get(`/api/feedback/${feedback.id}`)).status).toBe(401)
  expect((await anonymous.get(`/api/assets/${assetId}/owner`)).status).toBe(401)
  expect((await anonymous.get(`/api/images/${frameId}/owner`)).status).toBe(401)
  expect((await anonymous.get(`/api/canvases/${canvas.id}`)).status).toBe(401)
})
