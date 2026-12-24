import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteInRoot } from '../autonomy/store.js'
import { object } from './rpc.js'
import type { LeaseTicket } from './lease.js'
import { reviewCandidate } from './continuation.js'
import { isReasoningEffort, type ReasoningEffort } from './reasoning.js'

const filename = 'codex-controls.json'
type FileDelivery = 'sending' | 'sent' | 'failed' | 'uncertain'

export class ControlState {
  mirror: boolean
  model: string | undefined
  reasoningEffort: ReasoningEffort | undefined
  goalThread: string | undefined
  goalDeliveryPending: boolean | undefined
  goalTextDelivery: 'sending' | 'sent' | undefined
  pendingOwnerTask: { thread: string; objective: string; goalObjective?: string; waitingSince?: number; checkpoint?: string } | undefined
  private threads: string[]
  private goalLeases: Record<string, LeaseTicket>
  private goalFiles: Record<string, FileDelivery>

  constructor(private root: string, defaultMirror: boolean) {
    let data: ReturnType<typeof object> = {}
    try {
      data = object(JSON.parse(readFileSync(join(root, filename), 'utf8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Invalid Codex control state')
    }
    this.mirror = typeof data.mirror === 'boolean' ? data.mirror : defaultMirror
    this.model = typeof data.model === 'string' && data.model ? data.model : undefined
    this.reasoningEffort = isReasoningEffort(data.reasoningEffort) ? data.reasoningEffort : undefined
    this.goalThread = typeof data.goalThread === 'string' ? data.goalThread : undefined
    this.goalDeliveryPending = typeof data.goalDeliveryPending === 'boolean' ? data.goalDeliveryPending : undefined
    this.goalTextDelivery = data.goalTextDelivery === 'sending' || data.goalTextDelivery === 'sent'
      ? data.goalTextDelivery : undefined
    const pending = object(data.pendingOwnerTask)
    if (typeof pending.thread === 'string' && /^[a-z0-9-]{1,100}$/i.test(pending.thread) &&
        typeof pending.objective === 'string' && pending.objective.length <= 4000 &&
        reviewCandidate(pending.objective)) {
      this.pendingOwnerTask = {
        thread: pending.thread, objective: pending.objective,
        ...(typeof pending.checkpoint === 'string' && pending.checkpoint.length <= 800 ? { checkpoint: pending.checkpoint } : {}),
        ...(typeof pending.waitingSince === 'number' && Number.isSafeInteger(pending.waitingSince)
          ? { waitingSince: pending.waitingSince } : {}),
        ...(typeof pending.goalObjective === 'string' && Array.from(pending.goalObjective).length <= 4000
          ? { goalObjective: pending.goalObjective } : {}),
      }
    }
    this.goalFiles = Object.fromEntries(Object.entries(object(data.goalFiles)).flatMap(([key, value]) =>
      /^[a-f0-9]{64}$/.test(key) && (value === 'sending' || value === 'sent' || value === 'failed' || value === 'uncertain')
        ? [[key, value]] : []))
    this.goalLeases = Object.fromEntries(Object.entries(object(data.goalLeases)).flatMap(([key, raw]) => {
      const { nonce, ids } = object(raw)
      return /^[a-z0-9-]{1,100}$/i.test(key) && typeof nonce === 'string' && /^[a-f0-9-]{36}$/u.test(nonce) &&
        Array.isArray(ids) && ids.length <= 10 && ids.every(id => typeof id === 'string' && /^L-\d{8}-[a-f0-9]{8}$/u.test(id))
        ? [[key, { nonce, ids }]] : []
    }))
    this.threads = Array.isArray(data.threads)
      ? [...new Set(data.threads.filter((id): id is string => typeof id === 'string' && /^[a-z0-9-]{1,100}$/i.test(id)))].slice(0, 10)
      : []
  }

  get recent(): readonly string[] {
    return this.threads
  }

  goalLease(thread: string): LeaseTicket | undefined {
    return this.goalLeases[thread]
  }

  setGoalLease(thread: string, ticket?: LeaseTicket): void {
    const entries = Object.entries(this.goalLeases).filter(([id]) => id !== thread)
    if (ticket?.ids.length) entries.push([thread, ticket])
    const previous = this.goalLeases
    this.goalLeases = Object.fromEntries(entries.slice(-10))
    try { this.save(this.mirror, this.model, this.threads) } catch (error) {
      this.goalLeases = previous
      throw error
    }
  }

  setPendingOwnerTask(thread: string | null, objective?: string, goalObjective?: string, waitingSince?: number, checkpoint?: string): void {
    const previous = this.pendingOwnerTask
    if (!thread || (!objective && previous?.thread !== thread) ||
        (previous?.thread === thread && previous.objective === objective && previous.goalObjective === goalObjective && previous.waitingSince === waitingSince && previous.checkpoint === checkpoint)) return
    this.pendingOwnerTask = objective ? { thread, objective, ...(waitingSince ? { waitingSince } : {}), ...(checkpoint ? { checkpoint } : {}), ...(goalObjective ? { goalObjective } : {}) } : undefined
    try { this.save(this.mirror, this.model, this.threads) } catch (error) {
      this.pendingOwnerTask = previous
      throw error
    }
  }

  selectMirror(value: boolean): void {
    this.save(value, this.model, this.threads)
  }

  selectModel(model: string | undefined, effort?: ReasoningEffort): void {
    this.save(this.mirror, model, this.threads, effort ?? null)
  }

  selectGoal(thread: string | undefined, deliveryPending = false): void {
    const previous = this.goalThread
    const previousDelivery = this.goalDeliveryPending
    const previousTextDelivery = this.goalTextDelivery
    const previousFiles = this.goalFiles
    this.goalThread = thread
    this.goalDeliveryPending = !!thread && deliveryPending
    this.goalTextDelivery = undefined
    this.goalFiles = {}
    try { this.save(this.mirror, this.model, this.threads) } catch (error) {
      this.goalThread = previous
      this.goalDeliveryPending = previousDelivery
      this.goalTextDelivery = previousTextDelivery
      this.goalFiles = previousFiles
      throw error
    }
  }

  setGoalTextDelivery(thread: string, value: ControlState['goalTextDelivery']): void {
    if (thread !== this.goalThread) throw new Error('Goal conversation changed during delivery')
    const previous = this.goalTextDelivery
    this.goalTextDelivery = value
    try { this.save(this.mirror, this.model, this.threads) } catch (error) {
      this.goalTextDelivery = previous
      throw error
    }
  }

  goalFileDelivery(key: string): FileDelivery | undefined {
    return this.goalFiles[key]
  }

  setGoalFileDelivery(thread: string, key: string, value?: FileDelivery): void {
    if (thread !== this.goalThread) throw new Error('Goal conversation changed during attachment delivery')
    const previous = this.goalFiles
    this.goalFiles = { ...previous }
    if (value) this.goalFiles[key] = value
    else delete this.goalFiles[key]
    try { this.save(this.mirror, this.model, this.threads) } catch (error) {
      this.goalFiles = previous
      throw error
    }
  }

  remember(id: string): void {
    if (this.threads[0] !== id) this.save(this.mirror, this.model, [id, ...this.threads.filter(x => x !== id)].slice(0, 10))
  }

  private save(mirror: boolean, model: string | undefined, threads: string[], effort = this.reasoningEffort ?? null): void {
    atomicWriteInRoot({ root: this.root }, filename,
      JSON.stringify({
        mirror, model, reasoningEffort: effort ?? undefined, threads, goalThread: this.goalThread, goalLeases: this.goalLeases,
        goalDeliveryPending: this.goalDeliveryPending, goalTextDelivery: this.goalTextDelivery, goalFiles: this.goalFiles,
        pendingOwnerTask: this.pendingOwnerTask,
      }) + '\n')
    this.mirror = mirror
    this.model = model
    this.reasoningEffort = effort ?? undefined
    this.threads = threads
  }
}
