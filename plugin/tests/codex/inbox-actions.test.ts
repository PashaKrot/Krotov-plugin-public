import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from 'grammy/types'
import { executeChatAction, requestedChatAction } from '../../src/codex/chat-actions.js'
import { CodexInbox } from '../../src/codex/inbox.js'
import { automaticContinuation, updateContinuationScope } from '../../src/codex/continuation.js'

const owner = { id: 100, is_bot: false as const, first_name: 'Owner' }
const bot = { id: 1, is_bot: true as const, first_name: 'Example Bot' }
const chat = { id: owner.id, type: 'private' as const, first_name: owner.first_name }
function message(id: number, extra: Partial<Message> = {}): Message {
  return { message_id: id, date: 1, chat, from: owner, ...extra } as Message
}

test('preserves verified continuation across a restart before and after sending progress', () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-durable-handoff-'))
  try {
    const continuation = automaticContinuation('finish the task')
    let inbox = new CodexInbox(root, owner.id)
    inbox.receive(message(7))
    inbox.take()
    inbox.start(7, { continuation: continuation.context })
    inbox.assignTurn(7, 'turn-7')
    inbox = new CodexInbox(root, owner.id)
    expect(inbox.active?.work?.continuation).toEqual(continuation.context)
    inbox.complete(7, { text: 'Progress', files: [] }, true)
    inbox.complete(7, { text: '', files: [] })
    inbox = new CodexInbox(root, owner.id)
    expect(inbox.active?.outcome).toEqual({ stage: 'ready', reply: { text: '', files: [] }, continueGoal: true })
    expect(inbox.active?.work?.continuation).toEqual(continuation.context)
  } finally { rmSync(root, { force: true, recursive: true }) }
})

test('cancelling continuation survives restart without discarding queued work', () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-cancel-handoff-'))
  try {
    let inbox = new CodexInbox(root, owner.id)
    inbox.receive(message(7))
    inbox.receive(message(8))
    inbox.take()
    inbox.start(7, { continuation: automaticContinuation('finish').context })
    inbox.complete(7, { text: 'Progress', files: [] }, true)
    inbox.cancelContinuation()
    inbox = new CodexInbox(root, owner.id)
    expect(inbox.active?.work?.continuation).toBeUndefined()
    expect(inbox.active?.outcome).toEqual({ stage: 'ready', reply: { text: 'Progress', files: [] } })
    expect(inbox.size).toBe(1)
  } finally { rmSync(root, { force: true, recursive: true }) }
})

test('preserves scope corrections to the assigned turn across restart', () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-corrected-handoff-'))
  try {
    const { context } = automaticContinuation('Обнови мост и проверь тесты.')
    const updated = updateContinuationScope(context, 'Без перезапуска, только обнови файлы и проверь тесты.')
    expect(updated.objective).toContain('Без перезапуска')
    expect(updateContinuationScope(context, 'Хорошо, но без перезапуска.').objective).toContain('без перезапуска')
    expect(updateContinuationScope(context, 'Только скажи статус.')).toBe(context)
    const inbox = new CodexInbox(root, owner.id)
    inbox.receive(message(7))
    inbox.take()
    inbox.start(7, { continuation: context })
    inbox.assignTurn(7, 'turn-7')
    inbox.updateContinuation('old-turn', updated)
    expect(inbox.active?.work?.continuation).toEqual(context)
    inbox.updateContinuation('turn-7', updated)
    expect(new CodexInbox(root, owner.id).active?.work?.continuation).toEqual(updated)
  } finally { rmSync(root, { force: true, recursive: true }) }
})

test('recovers queued work and album fragments after restart without duplicating their IDs', () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-durable-inbox-'))
  try {
    let inbox = new CodexInbox(root, owner.id)
    expect(inbox.receive(message(1, { text: 'first' }))).toBe('accepted')
    inbox.receive(message(3, { media_group_id: '123' }))
    inbox = new CodexInbox(root, owner.id)
    expect(inbox.receive(message(3, { media_group_id: '123' }))).toBe('duplicate')
    inbox.receive(message(2, { media_group_id: '123' }))
    expect(inbox.sealAlbum('123')).toBe(true)
    expect(inbox.take()?.map(m => m.message_id)).toEqual([1])
    inbox = new CodexInbox(root, owner.id)
    expect(inbox.active?.messages.map(m => m.message_id)).toEqual([1])
    expect(inbox.take()).toBeUndefined()
    inbox.finish(1)
    expect(inbox.take()?.map(m => m.message_id)).toEqual([2, 3])
    inbox.finish(2)
    expect(inbox.take()).toBeUndefined()
    expect(() => inbox.receive(message(4, { from: bot }))).toThrow('owner mismatch')
  } finally { rmSync(root, { force: true, recursive: true }) }
})

test('moves a whole album atomically to the active follow-up and restores its order on fallback', () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-durable-album-'))
  try {
    let inbox = new CodexInbox(root, owner.id)
    inbox.receive(message(13, { media_group_id: 'photo-group' }))
    inbox.receive(message(12, { media_group_id: 'photo-group' }))
    expect(inbox.claimAlbumFollowUp('photo-group')?.map(m => m.message_id)).toEqual([12, 13])
    inbox = new CodexInbox(root, owner.id)
    expect(inbox.uncertainFollowUp?.message_id).toBe(12)
    expect(inbox.take()).toBeUndefined()
    inbox.finishFollowUp(12, true)
    expect(inbox.take()?.map(m => m.message_id)).toEqual([12, 13])
  } finally { rmSync(root, { force: true, recursive: true }) }
})

test('preserves the claimed request, the assigned turn and the undelivered result', () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-durable-inbox-'))
  try {
    let inbox = new CodexInbox(root, owner.id)
    inbox.receive(message(9, { text: 'request' }))
    inbox.take()
    inbox.start(9)
    inbox.assignTurn(9, 'turn-9')
    inbox = new CodexInbox(root, owner.id)
    expect(inbox.active?.outcome).toEqual({ stage: 'running', turnId: 'turn-9' })
    inbox.complete(9, { text: 'answer', files: ['result.txt'] })
    inbox = new CodexInbox(root, owner.id)
    expect(inbox.active?.outcome).toEqual({ stage: 'ready', reply: { text: 'answer', files: ['result.txt'] } })
    inbox.finish(9)
    expect(new CodexInbox(root, owner.id).active).toBeUndefined()
  } finally { rmSync(root, { force: true, recursive: true }) }
})

test('reserves the follow-up queue slot and retains its order after fallback or stop', () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-follow-up-order-'))
  try {
    let inbox = new CodexInbox(root, owner.id)
    inbox.beginFollowUp(message(5))
    for (let id = 6; id < 21; id++) expect(inbox.receive(message(id))).toBe('accepted')
    expect(inbox.receive(message(21))).toBe('full')
    inbox = new CodexInbox(root, owner.id)
    inbox.finishFollowUp(5, true)
    expect(inbox.size).toBe(16)
    expect(inbox.take()?.[0]?.message_id).toBe(5)
  } finally { rmSync(root, { force: true, recursive: true }) }
})

test('scopes pin, reaction and edit to the private quoted message and protects system cards', async () => {
  const calls: unknown[] = []
  const api = {
    async pinChatMessage(...args: unknown[]) { calls.push(['pin', ...args]) },
    async unpinChatMessage(...args: unknown[]) { calls.push(['unpin', ...args]) },
    async setMessageReaction(...args: unknown[]) { calls.push(['react', ...args]) },
    async editMessageText(...args: unknown[]) { calls.push(['edit', ...args]) },
  }
  const reply = message(7, { from: bot, text: 'reply' })
  expect(requestedChatAction('Полярная звезда, пожалуйста, закрепи этот ответ', 'Полярная звезда')).toBe('pin')
  expect(requestedChatAction('Полярная звезда, закрепи этот ответ', 'Другой агент')).toBeUndefined()
  expect(requestedChatAction('закрепи этот ответ')).toBe('pin')
  await executeChatAction(api, '100', 1, 'pin', reply, '')
  await executeChatAction(api, '100', 1, 'edit', reply, 'corrected')
  await executeChatAction(api, '100', 1, 'edit', message(8, { text: 'user message' }), 'blocked')
  await executeChatAction(api, '100', 1, 'unpin', message(9, { from: bot, text: '🔐 card' }), '')
  await executeChatAction(api, '100', 1, 'react', reply, '👍')
  expect(calls).toEqual([
    ['pin', '100', 7, { disable_notification: true }],
    ['edit', '100', 7, 'corrected', {}],
    ['react', '100', 7, '👍'],
  ])
})

test('steers early text in arrival order and groups the unhandled tail', () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-early-followups-'))
  try {
    let inbox = new CodexInbox(root, owner.id)
    inbox.receive(message(7, { text: 'Intro' }))
    expect(inbox.take()?.map(item => item.message_id)).toEqual([7])
    for (const id of [8, 9, 10, 11, 12]) inbox.receive(message(id, { text: 'Forward ' + id }))
    inbox = new CodexInbox(root, owner.id)
    const eligible = (item: Message) => item.message_id > 0 && !!item.text && !item.reply_to_message
    expect(inbox.claimQueuedText(eligible)?.map(item => item.message_id)).toEqual([8])
    expect(inbox.claimQueuedText(eligible)).toBeUndefined()
    inbox.finishFollowUp(8)
    expect(inbox.claimQueuedText(eligible)?.map(item => item.message_id)).toEqual([9])
    inbox.finishFollowUp(9, true)
    inbox.finish(7)
    expect(inbox.take(eligible)?.map(item => item.message_id)).toEqual([9, 10, 11, 12])
  } finally { rmSync(root, { force: true, recursive: true }) }
})

test('does not bypass an older quoted message or merge across a synthetic task', () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-ordered-followups-'))
  try {
    const inbox = new CodexInbox(root, owner.id)
    const eligible = (item: Message) => item.message_id > 0 && !!item.text && !item.reply_to_message
    inbox.receive(message(7, { text: 'Intro' }))
    inbox.take()
    inbox.receive(message(8, { text: 'Quoted update', reply_to_message: message(6) as NonNullable<Message['reply_to_message']> }))
    inbox.receive(message(9, { text: 'Forward' }))
    inbox.receive(message(-10, { text: 'Synthetic task' }))
    inbox.receive(message(11, { text: 'Another text' }))
    expect(inbox.claimQueuedText(eligible)).toBeUndefined()
    inbox.finish(7)
    expect(inbox.take(eligible)?.map(item => item.message_id)).toEqual([8])
    inbox.finish(8)
    expect(inbox.take(eligible)?.map(item => item.message_id)).toEqual([9])
  } finally { rmSync(root, { force: true, recursive: true }) }
})

test('keeps an adjacent owner instruction and forwarded document together across restart', () => {
  for (const documentFirst of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), 'krot-document-pair-'))
    try {
      const current = new CodexInbox(root, owner.id)
      const document = { file_id: 'document', file_unique_id: 'document' }
      const forwarded = { type: 'hidden_user' as const, date: 1, sender_user_name: 'Example author' }
      const text = message(documentFirst ? 12 : 11, { text: 'Read the attached brief' })
      const file = message(documentFirst ? 11 : 12, { document, caption: 'Original caption', forward_origin: forwarded })
      const [first, second] = documentFirst ? [file, text] : [text, file]
      current.receive(first, false, () => true)
      expect(current.attachmentPairDelay()).toBeGreaterThan(0)
      expect(new CodexInbox(root, owner.id).attachmentPairDelay()).toBeGreaterThan(0)
      expect(current.attachmentPairDelay(Date.now() + 2_001)).toBe(0)
      current.receive(second, false, () => true)
      const recovered = new CodexInbox(root, owner.id)
      expect(recovered.attachmentPairDelay(1_200)).toBe(0)
      expect(recovered.receive(file, false, () => true)).toBe('duplicate')
      expect(recovered.claimQueuedText(item => !!item.text)).toEqual([text, file])
      recovered.finishFollowUp(text.message_id, true)
      expect(recovered.take()).toEqual([text, file])
    } finally { rmSync(root, { force: true, recursive: true }) }
  }
})

test('keeps spaced messages and quoted documents separate', () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-document-separate-'))
  try {
    const inbox = new CodexInbox(root, owner.id)
    const document = { file_id: 'document', file_unique_id: 'document' }
    const text = message(11, { text: 'Read the attached brief' })
    inbox.receive(text, false, () => true)
    inbox.receive(message(12, { document, date: 5 }), false, () => true)
    inbox.receive(message(13, { text: 'Reply to the quoted file', date: 8 }), false, () => true)
    inbox.receive(message(14, { document, date: 8, reply_to_message: text }), false, () => true)
    expect(inbox.size).toBe(4)
    expect(inbox.take()?.map(item => item.message_id)).toEqual([11])
  } finally { rmSync(root, { force: true, recursive: true }) }
})
