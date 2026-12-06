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
