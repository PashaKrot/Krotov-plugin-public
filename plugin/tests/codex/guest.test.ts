import { expect, test } from 'bun:test'
import type { Chat, User } from 'grammy/types'
import { createGuestHandler } from '../../src/codex/guest.js'

const user = (id: number, is_bot = false): User => ({ id, is_bot, first_name: 'Guest' })
const group: Chat.GroupChat = { id: -12, type: 'group', title: 'Test group' }
const guest = {
  guest_query_id: 'telegram-reply-capability',
  from: user(11),
  chat: group,
  text: '@example_bot what does this mean?',
  reply_to_message: { message_id: 2, date: 1, chat: group, text: 'Quoted message', reply_to_message: undefined },
}

test('allows each configured caller, forwards only content and uses the original reply capability', async () => {
  const inputs: unknown[] = []
  const replies: unknown[] = []
  const handle = createGuestHandler([11, 22], async input => {
    inputs.push(input)
    return 'Answer'
  }, async (...args) => { replies.push(args) })
  await handle(guest)
  const { text: _, ...withoutText } = guest
  const privateChat: Chat.PrivateChat = { id: 33, type: 'private', first_name: 'Contact' }
  const privateGuest = { ...withoutText, guest_query_id: 'private-query', from: user(22), chat: privateChat,
    caption: 'An image', photo: [{ file_id: 'photo-id', file_unique_id: 'unique', width: 1, height: 1 }],
  }
  await handle(privateGuest)
  expect(inputs).toEqual([
    { text: guest.text, quote: 'Quoted message' },
    { text: 'An image', quote: 'Quoted message', photoId: 'photo-id' },
  ])
  expect(replies).toEqual([['telegram-reply-capability', 'Answer'], ['private-query', 'Answer']])
})

test('drops unknown, missing and bot callers before using content', async () => {
  const never = async () => { throw new Error('unexpected guest work') }
  const handle = createGuestHandler([11], never, never)
  const { from: _, guest_query_id: _query, ...withoutIdentity } = guest
  await handle({ ...guest, from: user(33) })
  await handle({ ...withoutIdentity, guest_query_id: guest.guest_query_id })
  await handle({ ...guest, from: user(11, true) })
  await handle({ ...withoutIdentity, from: guest.from })
  await handle({ ...guest, from: user(33), guest_bot_caller_user: user(11) })
})

test('runs and answers a duplicate only once, including after an ambiguous send failure', async () => {
  let runs = 0
  let sends = 0
  let resume!: () => void
  const pause = new Promise<void>(resolve => { resume = resolve })
  const handle = createGuestHandler([11], async () => {
    runs++
    await pause
    return 'Answer'
  }, async () => { sends++; throw new Error('connection lost') })
  const first = handle(guest)
  await handle(guest)
  resume()
  await expect(first).rejects.toThrow('connection lost')
  await handle(guest)
  expect([runs, sends]).toEqual([1, 1])
})

test('remembers only delivered exchanges for the same guest conversation and expires them', async () => {
  const inputs: Parameters<Parameters<typeof createGuestHandler>[1]>[0][] = []
  const handle = createGuestHandler([11, 22], async input => {
    inputs.push(input)
    return 'Start at 09:15.'
  }, async id => { if (id === 'failed') throw new Error('delivery failed') })
  const { reply_to_message: _, ...next } = guest

  await handle(guest)
  await handle({ ...next, guest_query_id: 'other-chat', chat: { ...group, id: -20 } })
  await handle({ ...next, guest_query_id: 'other-caller', from: user(22) })
  await handle({ ...next, guest_query_id: 'other-thread', message_thread_id: 3 })
  await expect(handle({ ...next, guest_query_id: 'failed', text: 'Not delivered' })).rejects.toThrow('delivery failed')
  await handle({ ...next, guest_query_id: 'follow-up', text: 'Make it two hours.' })
  expect(inputs.slice(0, 4).map(input => input.history)).toEqual([undefined, undefined, undefined, undefined])
  expect(inputs[5]?.history).toEqual([{ request: guest.text, quote: 'Quoted message', answer: 'Start at 09:15.' }])

  const originalNow = Date.now
  try {
    const later = originalNow() + 30 * 60 * 1000
    Date.now = () => later
    await handle({ ...next, guest_query_id: 'expired', text: 'What did we say?' })
    expect(inputs.at(-1)?.history).toBeUndefined()
  } finally { Date.now = originalNow }
})

test('serializes delivery with memory updates and keeps only four recent exchanges', async () => {
  const inputs: Parameters<Parameters<typeof createGuestHandler>[1]>[0][] = []
  let resolve!: () => void
  const delivery = new Promise<void>(finish => { resolve = finish })
  const handle = createGuestHandler([11], async input => {
    inputs.push(input)
    return 'Answer to ' + input.text
  }, async id => { if (id === 'first') await delivery })

  const first = handle({ ...guest, guest_query_id: 'first', text: 'Message 0' })
  const second = handle({ ...guest, guest_query_id: 'second', text: 'Message 1' })
  resolve()
  await Promise.all([first, second])
  expect(inputs[1]?.history?.map(exchange => exchange.request)).toEqual(['Message 0'])
  for (let index = 2; index < 7; index++) {
    await handle({ ...guest, guest_query_id: 'later-' + index, text: 'Message ' + index })
  }
  expect(inputs.at(-1)?.history?.map(exchange => exchange.request)).toEqual([
    'Message 2', 'Message 3', 'Message 4', 'Message 5',
  ])
})


test('does not share memory between channel direct-message topics or a missing topic', async () => {
  const histories: unknown[] = []
  const handle = createGuestHandler([11], async ({ history }) => {
    histories.push(history)
    return 'Answer'
  }, async () => {})
  const chat = { ...group, type: 'supergroup' as const, is_direct_messages: true as const }
  await handle({ ...guest, chat, guest_query_id: 'dm-1', direct_messages_topic: { topic_id: 1, user: user(11) } })
  await handle({ ...guest, chat, guest_query_id: 'dm-2', direct_messages_topic: { topic_id: 2, user: user(11) } })
  await handle({ ...guest, chat, guest_query_id: 'dm-unknown' })
  await handle({ ...guest, chat, guest_query_id: 'dm-1-again', direct_messages_topic: { topic_id: 1, user: user(11) } })
  expect(histories.slice(0, 3)).toEqual([undefined, undefined, undefined])
  expect(histories[3]).toHaveLength(1)
})

test('a pending delivery does not block generation in a different chat', async () => {
  let delivering!: () => void
  let release!: () => void
  const started = new Promise<void>(resolve => { delivering = resolve })
  const pending = new Promise<void>(resolve => { release = resolve })
  const handle = createGuestHandler([11], async () => 'Answer', async id => {
    if (id === 'slow') {
      delivering()
      await pending
    }
  })
  const first = handle({ ...guest, guest_query_id: 'slow' })
  await started
  try {
    expect(await handle({ ...guest, guest_query_id: 'independent', chat: { ...group, id: -20 } })).toBe('answered')
  } finally { release() }
  await first
})
