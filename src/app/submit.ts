/** Local task submission: the entry local scripts call to hand a task to the domain and to read its result. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { UserError, key, latestReport, reasonText, ticketStage, threadKey, type ThreadRef, type Ticket, type Trigger } from '../core/index.ts'
import { ticketOfSession, workerSessionId } from '../executor/dsh.ts'
import { LOCAL_ACTOR, SOURCE } from '../sources/local.ts'
import type { Settings } from './settings.ts'
import { SettingsConflict } from './settings.ts'
import type { Store } from './store.ts'

/** How long `GET submit/:trigger?wait=` may poll for a settled result, so a script can fetch the result synchronously. */
const MAX_WAIT_SECONDS = 60
/** The largest task text a submission carries; longer instructions belong in a file the worker can read. */
const SUBMIT_MAX_CHARS = 64_000
/** A report that needs no further submission follow-up: the caller may read the result and act. */
const SETTLED_REPORTS = ['ready', 'waiting', 'blocked', 'failed', 'dropped'] as const

export interface SubmitHost {
  readonly store: Pick<Store, 'settings' | 'blockRevision' | 'tickets' | 'triggers' | 'decisions' | 'threads'>
  readonly settings: Pick<Settings, 'save'>
  receive(trigger: Trigger): 'stored' | 'duplicate' | 'filtered'
}

export const SubmitRequest = z.object({
  text: z.string().trim().min(1).max(SUBMIT_MAX_CHARS),
  /** The caller's idempotency key: resubmitting with the same key and text is recorded once. */
  id: z.string().regex(/^[\w.-]{1,120}$/).optional(),
  /** The session (`worker-<ticket>`) or ticket whose conversation the task continues. */
  session_id: z.string().regex(/^[\w:-]{1,200}$/).optional(),
}).strict()
export type SubmitInput = z.infer<typeof SubmitRequest>

export interface SubmitReceipt {
  trigger_id: string
  thread: string
  received: 'stored' | 'duplicate' | 'filtered'
  /** The session that runs the ticket the task continued, when one is known. */
  session_id?: string
  ticket_id?: string
}
export interface SubmitStatus {
  trigger_id: string
  thread: string
  received: 'stored' | 'filtered'
  filtered_reason?: string
  /** Whether the trigger's Eval still runs on its thread. */
  evaluating: boolean
  decision?: { kind: string; reason: string; at: string }
  ticket?: {
    id: string
    title: string
    stage: ReturnType<typeof ticketStage>
    session_id: string
    report?: { state: string; summary: string; at: string }
    attention?: string
    ended?: { outcome: string; by: string; at: string }
  }
  /** Whether the result is final: no ticket, an ended one, or one whose latest report needs no further follow-up. */
  settled: boolean
}

/**
 * Adds the local caller to the Policy's allowed list for this Source once, so the gate admits its submissions as explicit
 * requests. A concurrent policy save retries once against the fresh revision.
 */
async function ensureAllowed(host: SubmitHost, retried = false): Promise<void> {
  const policy = host.store.settings().policy
  const part = policy.sources[SOURCE]
  if (part?.allowed.some(entry => entry.id === LOCAL_ACTOR)) return
  const allowed = [...(part?.allowed ?? []).filter(entry => entry.id !== LOCAL_ACTOR), { id: LOCAL_ACTOR }]
  const value = { rules: policy.rules, sources: { ...policy.sources, [SOURCE]: { ...(part ?? {}), allowed } } }
  try { await host.settings.save('policy', value, host.store.blockRevision('policy'), 'sync') }
  catch (error) {
    if (!(error instanceof SettingsConflict) || retried) throw error
    await ensureAllowed(host, true)
  }
}

/** The thread of the conversation `session_id` continues: the ticket's own first thread, where its subscription lives. */
function continuationThread(store: SubmitHost['store'], sessionId: string): { thread: ThreadRef; ticket: Ticket } {
  const ticket = store.tickets.get(ticketOfSession(sessionId) ?? sessionId)
  if (!ticket) throw new UserError('unknownTicket')
  const origin = store.triggers.get(ticket.origin.triggerId)
  return { thread: origin?.threads[0] ?? { source: SOURCE, id: `ticket-${ticket.id}` }, ticket }
}

/**
 * Records a submission as a Trigger of the local Source and receives it into the domain: a new task enters Eval on its own
 * thread; one with `session_id` lands on its ticket's thread, which fans out to the live ticket or resumes an ended one.
 */
export async function submit(host: SubmitHost, input: SubmitInput): Promise<SubmitReceipt> {
  await ensureAllowed(host)
  const at = new Date().toISOString()
  const continued = input.session_id ? continuationThread(host.store, input.session_id) : undefined
  const thread = continued ? continued.thread : { source: SOURCE, id: input.id ? `r-${input.id}` : randomUUID() }
  const id = key('local', threadKey(thread), input.text)
  const trigger: Trigger = { id, source: SOURCE, threads: [thread], actor: { source: SOURCE, id: LOCAL_ACTOR }, human: true,
    addressed: 'direct', at, text: input.text, meta: { kind: 'submit' } }
  const received = host.receive(trigger)
  const disposition = host.store.triggers.disposition(id)
  const decision = disposition?.decisionId ? host.store.decisions.get(disposition.decisionId) : undefined
  const ticketId = decision?.ticketId ?? continued?.ticket.id
  return { trigger_id: id, thread: threadKey(thread), received, ...(ticketId ? { session_id: workerSessionId(ticketId), ticket_id: ticketId } : {}) }
}

/** Builds the result view of a submitted trigger: its disposition, Decision, ticket stage and latest report. */
export function submitStatus(store: SubmitHost['store'], triggerId: string): SubmitStatus {
  const trigger = store.triggers.get(triggerId)
  if (!trigger) throw new UserError('unknownTrigger')
  const thread = threadKey(trigger.threads[0]!)
  const disposition = store.triggers.disposition(triggerId)
  const decision = disposition?.decisionId ? store.decisions.get(disposition.decisionId) : undefined
  const evaluating = !!store.threads.get(thread)?.evaluating?.triggerIds.includes(triggerId)
  const ticketId = decision?.ticketId ?? (disposition?.fanout.length === 1 ? disposition.fanout[0] : undefined)
  const ticket = ticketId ? store.tickets.get(ticketId) : undefined
  const report = ticket ? latestReport(ticket) : undefined
  const filtered = disposition?.filtered
  const ended = ticket?.ended
  const ticketView = ticket && {
    id: ticket.id, title: ticket.title, stage: ticketStage(ticket), session_id: workerSessionId(ticket.id),
    ...(report ? { report } : {}), ...(ticket.attention ? { attention: ticket.attention.question } : {}),
    ...(ended ? { ended: { outcome: ended.outcome, by: ended.by, at: ended.at } } : {}),
  }
  const status: SubmitStatus = { trigger_id: triggerId, thread, received: filtered ? 'filtered' : 'stored',
    ...(filtered ? { filtered_reason: reasonText(filtered) } : {}), evaluating,
    ...(decision ? { decision: { kind: decision.kind, reason: reasonText(decision.reason), at: decision.at } } : {}),
    ...(ticketView ? { ticket: ticketView } : {}), settled: false }
  status.settled = !!filtered || (decision?.kind === 'ignore' || decision?.kind === 'unavailable')
    || !!ended || (!!report && (SETTLED_REPORTS as readonly string[]).includes(report.state))
  return status
}

/** Reads the result of a submission, polling up to `waitSeconds` (at most 60) until it settles. */
export async function submitStatusFor(store: SubmitHost['store'], triggerId: string, waitSeconds: number): Promise<SubmitStatus> {
  const deadline = Date.now() + Math.min(Math.max(waitSeconds, 0), MAX_WAIT_SECONDS) * 1000
  let status = submitStatus(store, triggerId)
  while (!status.settled && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 500))
    status = submitStatus(store, triggerId)
  }
  return status
}
