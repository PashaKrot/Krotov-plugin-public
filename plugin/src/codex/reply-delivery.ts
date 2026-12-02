import { splitMessage } from '../format/chunk.js'
import { markdownToTelegramHtml } from '../format/html.js'
import { splitLongBlock } from '../format/paragraphs.js'
import { protectOutbound, protectOutboundParts } from '../format/protect-outbound.js'
import { render, separateSeam, visibleToHtml } from '../format/telegram-visible.js'
import { classifySendError } from '../safety/reliable-telegram-api.js'

export type PartStatus = 'sending' | 'sent' | 'fallback' | 'failed' | 'uncertain'

export async function deliverReplyPart<T>(
  previous: PartStatus | undefined,
  persist: (state: PartStatus | undefined) => void,
  send: () => Promise<T>,
  needsFallback?: (value: T) => boolean,
): Promise<{ state: Exclude<PartStatus, 'sending'>; value?: T }> {
  if (previous === 'sending') {
    persist('uncertain')
    return { state: 'uncertain' }
  }
  if (previous) return { state: previous }
  persist('sending')
  let value: T
  try {
    value = await send()
  } catch (error) {
    const { kind } = classifySendError(error, 30_000)
    if (kind === 'pre_send' || kind === 'rate_limited') {
      persist(undefined)
      throw error
    }
    const state = kind === 'ambiguous' ? 'uncertain' : 'failed'
    persist(state)
    return { state }
  }
  const state = needsFallback?.(value) ? 'fallback' : 'sent'
  persist(state)
  return { state, value }
}

interface ReplyReceipts {
  replyPart(id: number, key: string): PartStatus | undefined
  replyPlan(id: number): readonly string[] | undefined
  setReplyPlan(id: number, parts: readonly string[]): void
}

/** Saves the exact HTML chunks before their numbered delivery receipts are written. */
export function plannedTextParts(receipts: ReplyReceipts, id: number, normalizedText: string,
  secrets?: readonly string[]): string[] {
  const saved = receipts.replyPlan(id)
  const maskParts = (parts: readonly string[]): string[] => {
    const safe = protectOutboundParts(parts.map(text => ({ text, parseMode: 'HTML' })), secrets)
    let before = ''
    return safe.map((part, index) => {
      const state = receipts.replyPart(id, 'text:' + index)
      const mayHaveBeenSent = state === 'sent' || state === 'uncertain' || state === 'sending'
      const text = mayHaveBeenSent ? parts[index]! : part.text
      const shown = render(text, 'HTML')
      const separated = mayHaveBeenSent || !shown.text ? shown : separateSeam(before, shown, secrets ?? [])
      if (state !== 'failed' && state !== 'fallback') before += separated.text
      return separated === shown ? text : visibleToHtml(separated)
    })
  }
  if (saved) {
    const safe = maskParts(saved)
    if (safe.some((part, index) => part !== saved[index])) receipts.setReplyPlan(id, safe)
    return safe
  }
  // Unversioned Krotov receipts count chunks from the original, ungrouped text.
  const legacy = receipts.replyPart(id, 'text:0') !== undefined
  const html = markdownToTelegramHtml(legacy ? normalizedText : splitLongBlock(normalizedText))
  const parts = legacy ? maskParts(splitMessage(html))
    : splitMessage(protectOutbound({ text: html, parseMode: 'HTML' }, secrets).text)
  if (parts.length > 0) receipts.setReplyPlan(id, parts)
  return parts
}
