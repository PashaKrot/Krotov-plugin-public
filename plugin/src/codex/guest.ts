import type { Message } from 'grammy/types'
import { GuestQueryRegistry } from '../telegram/guest-queries.js'

type GuestMessage = Pick<Message, 'from' | 'guest_bot_caller_user' | 'guest_query_id' |
  'text' | 'caption' | 'photo' | 'voice' | 'document' | 'quote'> & {
  reply_to_message?: Pick<Message, 'text' | 'caption' | 'photo'>
}

export interface GuestInput {
  text: string
  quote?: string
  photoId?: string
  voice?: Message['voice']
  document?: Message['document']
}

const MAX_GUEST_REQUESTS = 2
const MAX_INPUT_LENGTH = 4096
const MAX_ANSWER_LENGTH = 4096

export function createGuestHandler(
  allowedUserIds: readonly number[],
  generate: (input: GuestInput) => Promise<string>,
  answer: (queryId: string, text: string) => Promise<void>,
) {
  const allowed = new Set(allowedUserIds)
  const queries = new GuestQueryRegistry()
  let running = 0
  let generationTail: Promise<void> = Promise.resolve()

  return async (message: GuestMessage): Promise<'denied' | 'answered' | undefined> => {
    const caller = message.from ?? message.guest_bot_caller_user
    if (!caller || caller.is_bot || !allowed.has(caller.id)) return 'denied'
    if (message.from && message.guest_bot_caller_user && message.from.id !== message.guest_bot_caller_user.id) return
    const queryId = message.guest_query_id
    if (!queryId || running >= MAX_GUEST_REQUESTS) return
    const text = (message.text ?? message.caption ?? '').trim().slice(0, MAX_INPUT_LENGTH)
    const quoted = message.reply_to_message
    const quote = (message.quote?.text ?? quoted?.text ?? quoted?.caption ?? '').trim().slice(0, MAX_INPUT_LENGTH)
    const { voice, document } = message
    const photoId = message.photo?.at(-1)?.file_id
    if (!text && !quote && !photoId && !voice && !document) return

    if (!queries.register({ guestQueryId: queryId, callerUserId: String(caller.id), messageText: '' })) return
    if (queries.claim(queryId).kind !== 'ok') return
    running++
    try {
      const request = generationTail.then(() => generate({
        text, ...(quote && { quote }), ...(photoId && { photoId }),
        ...(voice && { voice }), ...(document && { document }),
      }))
      generationTail = request.then(() => {}, () => {})
      const result = await request
      const response = result.trim()
      if (response) {
        await answer(queryId, Array.from(response).slice(0, MAX_ANSWER_LENGTH).join(''))
        return 'answered'
      }
      return
    } finally {
      running--
      // A transport failure can mean Telegram already accepted the answer.
      queries.confirm(queryId)
    }
  }
}
