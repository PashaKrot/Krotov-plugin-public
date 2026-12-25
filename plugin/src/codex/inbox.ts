import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Message } from 'grammy/types'
import { atomicWriteInRoot } from '../autonomy/store.js'
import type { ContinuationContext } from './continuation.js'
import type { LeaseTicket } from './lease.js'
import type { PartStatus } from './reply-delivery.js'

const filename = 'codex-inbox.json'
const limit = 16
const attachmentPairWindowMs = 2_000

function attachmentPairKind(message: Message): 'text' | 'document' | undefined {
  if (message.message_id <= 0 || message.reply_to_message || message.media_group_id) return
  if (message.document && !message.animation) return 'document'
  if (!message.forward_origin && message.text?.trim() && !message.text.trimStart().startsWith('/')) return 'text'
}

function isAttachmentPair(first: Message, second: Message): boolean {
  const firstKind = attachmentPairKind(first)
  const secondKind = attachmentPairKind(second)
  return firstKind !== undefined && secondKind !== undefined && firstKind !== secondKind &&
    second.message_id === first.message_id + 1 &&
    second.date >= first.date && (second.date - first.date) * 1_000 <= attachmentPairWindowMs
}
export function collectableDocument(message: Message): boolean {
  return attachmentPairKind(message) === 'document'
}
export type InboxReply = { text: string; files: string[]; replyTo?: number }
type Work = { continuation?: ContinuationContext; lease?: LeaseTicket; mayRestartBridge?: true;
  verificationEligible?: true; voiceTaskText?: string }
type Outcome = { stage: 'claimed' } | { stage: 'running'; turnId?: string } |
  { stage: 'ready'; reply: InboxReply; continueGoal?: true; restartBridge?: true; restartVerification?: true;
    delivery?: Record<string, PartStatus>; textPlan?: string[] }
type Active = { messages: Message[]; outcome: Outcome; work?: Work }
type Pending = { ready: Message[][]; albums: Record<string, Message[]>; accepted: number[]; active?: Active;
  followUp?: Message[]; followUpIndex?: number; attachmentPairWait?: { id: number; until: number } }

export class CodexInbox {
  private state: Pending = { ready: [], albums: {}, accepted: [] }

  constructor(private root: string, private ownerId: number) {
    try {
      const saved = JSON.parse(readFileSync(join(this.root, filename), 'utf8')) as Omit<Pending, 'followUp'> & {
        followUp?: Message | Message[]
      }
      const { followUp, ...pending } = saved
      const state: Pending = { ...pending, ...(followUp ? { followUp: Array.isArray(followUp) ? followUp : [followUp] } : {}) }
      if (!Array.isArray(state.ready) || !Array.isArray(state.accepted) || !state.albums ||
          ![...state.ready, ...Object.values(state.albums), ...(state.active ? [state.active.messages] : []),
            ...(state.followUp ? [state.followUp] : [])].every(group =>
            Array.isArray(group) && group.length > 0 && group.length <= 10 && group.every(msg => this.isOwner(msg)))) {
        throw new Error('Invalid Codex inbox')
      }
      this.state = state
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  get size(): number {
    return this.state.ready.length
  }

  attachmentPairDelay(now = Date.now()): number {
    const [group] = this.state.ready
    if (this.state.ready.length !== 1 || group?.length !== 1 || !attachmentPairKind(group[0]!)) return 0
    const wait = this.state.attachmentPairWait
    if (wait?.id !== group[0]!.message_id || !Number.isFinite(wait.until)) return 0
    return Math.max(0, Math.min(attachmentPairWindowMs, wait.until - now))
  }

  get recoveredAlbums(): Record<string, Message[]> {
    return this.state.albums
  }

  get active(): Active | undefined {
    return this.state.active
  }

  get uncertainFollowUp(): Message | undefined {
    return this.state.followUp?.[0]
  }

  beginFollowUp(message: Message): 'accepted' | 'duplicate' | 'full' {
    if (!this.isOwner(message)) throw new Error('Codex inbox owner mismatch')
    if (this.state.accepted.includes(message.message_id)) return 'duplicate'
    if (this.state.followUp || this.state.ready.length + Object.keys(this.state.albums).length >= limit) return 'full'
    this.save({ ...this.state, accepted: [...this.state.accepted.slice(-299), message.message_id],
      followUp: [message], followUpIndex: this.state.ready.length })
    return 'accepted'
  }

  claimQueuedText(eligible: (message: Message) => boolean): Message[] | undefined {
    const [group, ...ready] = this.state.ready
    if (this.state.followUp || !group) return
    const single = group.length === 1 && eligible(group[0]!)
    const pair = group.length === 2 &&
      (isAttachmentPair(group[0]!, group[1]!) || isAttachmentPair(group[1]!, group[0]!)) && group.some(eligible)
    if (!single && !pair) return
    this.save({ ...this.state, ready, followUp: group, followUpIndex: 0 })
    return group
  }

  finishFollowUp(id: number, enqueue = false): void {
    const { followUp, followUpIndex, ...pending } = this.state
    if (followUp?.[0]?.message_id === id) {
      const ready = pending.ready.slice()
      if (enqueue) ready.splice(followUpIndex ?? ready.length, 0, followUp)
      this.save({ ...pending, ready })
    }
  }

  receive(message: Message, prioritize = false, canPair?: (message: Message) => boolean): 'accepted' | 'duplicate' | 'full' {
    if (!this.isOwner(message)) throw new Error('Codex inbox owner mismatch')
    if (this.state.accepted.includes(message.message_id)) return 'duplicate'
    const group = message.media_group_id
    if (group && !/^[a-zA-Z0-9_-]{1,64}$/.test(group)) throw new Error('Invalid Telegram media group')
    const count = this.state.ready.length + Object.keys(this.state.albums).length + Number(!!this.state.followUp)
    const tail = this.state.ready.at(-1)
    const previous = tail?.length === 1 ? tail[0] : undefined
    const waitsForPair = !prioritize && !group && canPair?.(message) && attachmentPairKind(message)
    const pair = waitsForPair && previous && canPair?.(previous) && isAttachmentPair(previous, message)
    if (count >= limit && !pair && (!group || !Object.hasOwn(this.state.albums, group))) return 'full'
    const accepted = [...this.state.accepted.slice(-299), message.message_id]
    if (group) {
      const existing = Object.hasOwn(this.state.albums, group) ? this.state.albums[group]! : []
      if (existing.length >= 10) return 'full'
      this.save({ ...this.state, accepted, albums: { ...this.state.albums, [group]: [...existing, message] } })
    } else {
      const ready = [...this.state.ready]
      if (pair && previous) {
        // Keep the owner's instruction first even when Telegram delivered the document first.
        ready[ready.length - 1] = collectableDocument(previous) ? [message, previous] : [previous, message]
      }
      else if (prioritize) ready.unshift([message])
      else ready.push([message])
      const followUpIndex = this.state.followUpIndex
      const attachmentPairWait = waitsForPair && !pair
        ? { id: message.message_id, until: Date.now() + attachmentPairWindowMs }
        : undefined
      this.save({ ...this.state, accepted, ready, attachmentPairWait,
        ...(prioritize && followUpIndex !== undefined ? { followUpIndex: followUpIndex + 1 } : {}) })
    }
    return 'accepted'
  }

  sealAlbum(id: string): boolean {
    return this.moveAlbum(id, false) !== undefined
  }

  claimAlbumFollowUp(id: string): Message[] | undefined {
    if (this.state.followUp) return
    return this.moveAlbum(id, true)
  }

  private moveAlbum(id: string, followUp: boolean): Message[] | undefined {
    const group = Object.hasOwn(this.state.albums, id) ? this.state.albums[id] : undefined
    if (!group) return
    const albums = { ...this.state.albums }
    delete albums[id]
    const ordered = [...group].sort((a, b) => a.message_id - b.message_id)
    this.save(followUp ? { ...this.state, albums, followUp: ordered, followUpIndex: this.state.ready.length }
      : { ...this.state, albums, ready: [...this.state.ready, ordered] })
    return ordered
  }

  take(batchText?: (message: Message) => boolean): Message[] | undefined {
    if (this.state.active || this.state.followUp) return
    const [first] = this.state.ready
    if (!first) return
    const group = [...first]
    let count = 1
    if (batchText && first.length === 1 && batchText(first[0]!)) {
      for (const candidate of this.state.ready.slice(1, 10)) {
        if (candidate.length !== 1 || !batchText(candidate[0]!)) break
        group.push(candidate[0]!)
        count++
      }
    }
    this.save({ ...this.state, ready: this.state.ready.slice(count), active: { messages: group, outcome: { stage: 'claimed' } } })
    return group
  }

  retryClaim(): void {
    const { active, ...pending } = this.state
    if (active?.outcome.stage === 'claimed') this.save({ ...pending, ready: [active.messages, ...pending.ready] })
  }

  start(id: number, work?: Work): void {
    this.updateActive(id, { stage: 'running' }, work)
  }

  assignTurn(id: number, turnId: string): void {
    this.updateActive(id, { stage: 'running', turnId })
  }

  updateContinuation(turnId: string, context: ContinuationContext): void {
    const active = this.state.active
    if (active?.outcome.stage !== 'running' || active.outcome.turnId !== turnId ||
        active.work?.continuation?.marker !== context.marker) return
    this.updateActive(active.messages[0]!.message_id, active.outcome, { ...active.work, continuation: context })
  }

  complete(id: number, reply: InboxReply, continueGoal?: boolean, restartBridge?: boolean, restartVerification?: boolean): void {
    const previous = this.state.active?.outcome
    const ready = previous?.stage === 'ready' ? previous : undefined
    const pending = continueGoal ?? ready?.continueGoal
    const restart = restartBridge ?? ready?.restartBridge
    const verify = restartVerification ?? ready?.restartVerification
    this.updateActive(id, { stage: 'ready', reply, ...(pending ? { continueGoal: true } : {}),
      ...(!pending && restart ? { restartBridge: true, ...(verify ? { restartVerification: true } : {}) } : {}) })
  }

  replyPart(id: number, key: string): PartStatus | undefined {
    const active = this.state.active
    return active?.messages[0]?.message_id === id && active.outcome.stage === 'ready'
      ? active.outcome.delivery?.[key] : undefined
  }

  setReplyPart(id: number, key: string, value: PartStatus | undefined): void {
    const active = this.state.active
    if (active?.messages[0]?.message_id !== id || active.outcome.stage !== 'ready') {
      throw new Error('Pending reply changed during delivery')
    }
    const delivery = { ...active.outcome.delivery }
    if (value) delivery[key] = value
    else delete delivery[key]
    this.updateActive(id, { ...active.outcome, delivery })
  }

  replyPlan(id: number): readonly string[] | undefined {
    const active = this.state.active
    if (active?.messages[0]?.message_id !== id || active.outcome.stage !== 'ready') return undefined
    const plan = active.outcome.textPlan
    return Array.isArray(plan) && plan.length && plan.every(part => typeof part === 'string')
      ? plan : undefined
  }

  setReplyPlan(id: number, parts: readonly string[]): void {
    const active = this.state.active
    if (active?.messages[0]?.message_id !== id || active.outcome.stage !== 'ready') {
      throw new Error('Pending reply changed during delivery')
    }
    this.updateActive(id, { ...active.outcome, textPlan: [...parts] })
  }

  finish(id: number): void {
    const { active, ...pending } = this.state
    if (active?.messages[0]?.message_id === id) this.save(pending)
  }

  cancelContinuation(): void {
    const active = this.state.active
    if (!active) return
    const { continuation, mayRestartBridge, verificationEligible, voiceTaskText, ...work } = active.work ?? {}
    const restart = active.outcome.stage === 'ready' && active.outcome.restartBridge
    if (!continuation && !mayRestartBridge && !verificationEligible && !voiceTaskText && !restart) return
    const outcome = active.outcome.stage === 'ready'
      ? { stage: 'ready' as const, reply: active.outcome.reply,
        ...(active.outcome.delivery ? { delivery: active.outcome.delivery } : {}),
        ...(active.outcome.textPlan ? { textPlan: active.outcome.textPlan } : {}) } : active.outcome
    this.save({ ...this.state, active: { ...active, work, outcome } })
  }

  private updateActive(id: number, outcome: Outcome, work?: Work): void {
    const active = this.state.active
    if (active?.messages[0]?.message_id === id) this.save({
      ...this.state, active: { ...active, outcome, ...(work ? { work } : {}) },
    })
  }

  clear(): number {
    const count = this.state.ready.length + Object.keys(this.state.albums).length
    if (count) this.save({ ...this.state, ready: [], albums: {} })
    return count
  }

  private isOwner(message: Message): boolean {
    return message?.chat?.type === 'private' && message.chat.id === this.ownerId &&
      message.from?.id === this.ownerId && !message.from.is_bot && Number.isSafeInteger(message.message_id)
  }

  private save(state: Pending): void {
    atomicWriteInRoot({ root: this.root }, filename, JSON.stringify(state) + '\n')
    this.state = state
  }
}
