import { afterAll, beforeAll, expect, it } from 'vitest'
import type { AgentTask, Canvas, TaskFeedback } from '../shared/types'
import { Client, startServer, type Server } from './harness.ts'

/* Owner lookups: GET /api/tasks/:id and /api/feedback/:id say which canvas an
   id belongs to, and answer a canvas the caller cannot see like a missing id. */

let server: Server
let owner: Client
let stranger: Client
let canvas: Canvas
let task: AgentTask
let feedback: TaskFeedback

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

it('answers an unknown id with 404', async () => {
  expect((await owner.get('/api/tasks/no-such-task')).status).toBe(404)
  expect((await owner.get('/api/feedback/no-such-feedback')).status).toBe(404)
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
  expect((await anonymous.get(`/api/canvases/${canvas.id}`)).status).toBe(401)
})
