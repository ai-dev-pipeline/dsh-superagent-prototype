/** The local task API: a token-bearing submission enters Eval as an explicit request, a session-id continues a ticket, and the result is readable. */
import { afterEach, expect, it } from 'vitest'
import { CHAT, feishu, startRuntime, type Host } from './fixtures/host.ts'
import { apiToken, tokenAuthorized } from '../src/app/token.ts'
import { join } from 'node:path'
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

const withToken = (host: Host, headers: Record<string, string> = {}) => ({ authorization: `Bearer ${apiToken(host.directory)}`, ...headers })

it('creates the state directory token once, mode 0600, and accepts only its Bearer value', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orchestrator-token-'))
  try {
    const token = apiToken(directory)
    expect(token).toMatch(/^[\w-]{32,64}$/)
    const file = join(directory, 'api-token')
    expect(readFileSync(file, 'utf8').trim()).toBe(token)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    // An existing well-formed token is kept, not replaced.
    expect(apiToken(directory)).toBe(token)
    expect(tokenAuthorized(directory, `Bearer ${token}`)).toBe(true)
    expect(tokenAuthorized(directory, `Bearer ${token}x`)).toBe(false)
    expect(tokenAuthorized(directory, 'Bearer')).toBe(false)
    expect(tokenAuthorized(directory, undefined)).toBe(false)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

it('refuses a submission without the state directory token, and answers one that carries it', async () => {
  h = await startRuntime()
  const body = { text: '运行 pnpm test 并修复失败' }
  const noToken = await h.api('POST', 'submit', body)
  expect(noToken).toMatchObject({ status: 401, body: { error: expect.stringContaining('api-token') } })
  const wrong = await h.api('POST', 'submit', body, { authorization: 'Bearer nope' })
  expect(wrong).toMatchObject({ status: 401 })
  const read = await h.api('GET', 'submit/local-unknown', undefined, withToken(h))
  expect(read).toMatchObject({ status: 404, body: { error: 'Unknown trigger' } })
})

it('admits a new task as an explicit request, and its result settles once the ticket reports', async () => {
  h = await startRuntime()
  const receipt = await h.api('POST', 'submit', { text: '运行 pnpm test 并修复失败', id: 'job-41' }, withToken(h))
  expect(receipt).toMatchObject({ status: 200, body: { received: 'stored', thread: expect.stringMatching(/^local:r-job-41$/) } })
  const triggerId = (receipt.body as { trigger_id: string }).trigger_id
  // First use seeds the Policy's local part with the local caller, so the gate admits the task as explicit.
  expect(h.runtime.store.settings().policy.sources.local).toMatchObject({ allowed: [{ id: 'local-script' }] })
  await h.runtime.idle()
  expect(h.candidates()).toContain(triggerId)
  // Before the main Session routes it, the submission's Eval holds the trigger and no Decision exists.
  const still = await h.api('GET', `submit/${triggerId}`, undefined, withToken(h))
  expect(still.body).toMatchObject({ received: 'stored', evaluating: true, settled: false })
  await h.route({ kind: 'accept', trigger_id: triggerId, title: '运行测试并修复', worktree_name: 'fix-tests', acknowledgement: '收到，开始运行测试。' })
  await h.runtime.idle()
  const result = await h.api('GET', `submit/${triggerId}?wait=1`, undefined, withToken(h))
  expect(result).toMatchObject({ status: 200, body: { settled: false, decision: { kind: 'accept' },
    ticket: { stage: { stage: 'working' }, session_id: expect.stringMatching(/^worker-/) } } })
  const ticketId = (result.body as { ticket?: { id: string } }).ticket!.id
  // A fresh submission names no ticket yet; only its result does.
  expect((receipt.body as { ticket_id?: string }).ticket_id).toBeUndefined()
  // The same key and text record once; a resubmitting script learns the ticket it already started.
  const again = await h.api('POST', 'submit', { text: '运行 pnpm test 并修复失败', id: 'job-41' }, withToken(h))
  expect(again).toMatchObject({ status: 200, body: { received: 'duplicate', ticket_id: ticketId } })
})

it('continues a ticket\'s conversation through its session id, which the worker receives as a follow-up', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  h.deliveries.mockClear()
  const receipt = await h.api('POST', 'submit', { text: '顺便把标题也改了', session_id: sessionId }, withToken(h))
  expect(receipt).toMatchObject({ status: 200, body: { received: 'stored', ticket_id: ticket.id, session_id: sessionId } })
  await h.runtime.idle()
  // The follow-up reached the worker on the ticket's own thread; no new Eval or candidate started.
  expect(h.relays(sessionId)).toEqual([expect.objectContaining({ text: '顺便把标题也改了' })])
  expect(h.candidates()).toEqual([])
  const status = await h.api('GET', `submit/${(receipt.body as { trigger_id: string }).trigger_id}`, undefined, withToken(h))
  expect(status).toMatchObject({ status: 200, body: { settled: false, ticket: { id: ticket.id } } })
  expect(status.body.ticket).not.toHaveProperty('ended')
})

it('continues an ended ticket by its id, and refuses a session id that names no ticket', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  // The executor's ready report ends the ticket; a person's later message on its thread resumes it under the same mandate.
  h.runtime.engine.report(ticket.id, { state: 'ready', summary: '修好了' })
  const missing = await h.api('POST', 'submit', { text: '再来一次', session_id: 'worker-absent' }, withToken(h))
  expect(missing).toMatchObject({ status: 404, body: { error: 'Unknown ticket' } })
  h.deliveries.mockClear()
  const receipt = await h.api('POST', 'submit', { text: '再修一次', session_id: ticket.id }, withToken(h))
  expect(receipt).toMatchObject({ status: 200, body: { received: 'stored', ticket_id: ticket.id, session_id: `worker-${ticket.id}` } })
  await h.runtime.idle()
  // The worker receives the resuming message (plain text, beside the resume notice).
  expect(h.deliveries.mock.calls.map(([call]) => call.text).some(text => text.includes('再修一次'))).toBe(true)
})

it('rejects an empty task text', async () => {
  h = await startRuntime()
  const bad = await h.api('POST', 'submit', { text: '   ' }, withToken(h))
  expect(bad).toMatchObject({ status: 400 })
})

it('keeps the submission queue usable while the thread of a new task evaluates in a batch', async () => {
  h = await startRuntime()
  const first = await h.api('POST', 'submit', { text: '第一件事', id: 'a' }, withToken(h))
  const second = await h.api('POST', 'submit', { text: '第二件事', id: 'b' }, withToken(h))
  // Distinct keys give distinct threads, so each task is judged on its own instead of batching into one Eval.
  expect((first.body as { thread: string }).thread).not.toBe((second.body as { thread: string }).thread)
  await h.runtime.idle()
  expect(h.candidates()).toHaveLength(2)
})
