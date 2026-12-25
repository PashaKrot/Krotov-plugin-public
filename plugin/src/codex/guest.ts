import type { Message } from 'grammy/types'
import { GuestQueryRegistry } from '../telegram/guest-queries.js'

type GuestMessage = Pick<Message, 'from' | 'guest_bot_caller_user' | 'guest_query_id' |
  'chat' | 'message_thread_id' | 'is_topic_message' | 'direct_messages_topic' | 'business_connection_id' | 'text' | 'caption' | 'photo' | 'voice' | 'document' | 'quote'> & {
  reply_to_message?: Pick<Message, 'text' | 'caption' | 'photo'>
}

type GuestExchange = { request: string; quote?: string; answer: string }

export interface GuestInput {
  text: string
  quote?: string
  history?: readonly GuestExchange[]
  photoId?: string
  voice?: Message['voice']
  document?: Message['document']
}

const MAX_GUEST_REQUESTS = 2
const MAX_INPUT_LENGTH = 4096
const MAX_ANSWER_LENGTH = 4096
const CONTEXT_TTL_MS = 30 * 60 * 1000
const MAX_CONTEXTS = 64
const MAX_EXCHANGES = 4
const MAX_CONTEXT_FIELD_LENGTH = 1024

export function createGuestHandler(
  allowedUserIds: readonly number[],
  generate: (input: GuestInput) => Promise<string>,
  answer: (queryId: string, text: string) => Promise<void>,
) {
  const allowed = new Set(allowedUserIds)
  const queries = new GuestQueryRegistry()
  const contexts = new Map<string, { exchanges: GuestExchange[]; until: number; timer: ReturnType<typeof setTimeout> }>()
  const forget = (key: string) => {
    const context = contexts.get(key)
    if (!context) return
    clearTimeout(context.timer)
    contexts.delete(key)
  }
  let running = 0
  let generationTail: Promise<void> = Promise.resolve()
  const deliveries = new Map<string, Promise<void>>()

  return async (message: GuestMessage): Promise<'denied' | 'answered' | undefined> => {
    const caller = message.from ?? message.guest_bot_caller_user
    if (!caller || caller.is_bot || !allowed.has(caller.id)) return 'denied'
    if (message.from && message.guest_bot_caller_user && message.from.id !== message.guest_bot_caller_user.id) return
    const queryId = message.guest_query_id
    if (!queryId || running >= MAX_GUEST_REQUESTS) return
    const text = (message.text ?? message.caption ?? '').trim().slice(0, MAX_INPUT_LENGTH)
    const { chat, message_thread_id: threadId, direct_messages_topic: directTopic } = message
    const identifiableChat = chat && Number.isSafeInteger(chat.id) &&
      (!chat.is_direct_messages || Number.isSafeInteger(directTopic?.topic_id)) &&
      (!message.is_topic_message || Number.isSafeInteger(threadId))
    const key = identifiableChat
      ? JSON.stringify([chat.type, chat.id, threadId ?? null, directTopic?.topic_id ?? null,
        message.business_connection_id ?? null, caller.id])
      : undefined
    const quoted = message.reply_to_message
    const quote = (quoted?.text ?? quoted?.caption ?? message.quote?.text ?? '').trim().slice(0, MAX_INPUT_LENGTH)
    const { voice, document } = message
    const photoId = message.photo?.at(-1)?.file_id
    if (!text && !quote && !photoId && !voice && !document) return

    if (!queries.register({ guestQueryId: queryId, callerUserId: String(caller.id), messageText: '' })) return
    if (queries.claim(queryId).kind !== 'ok') return
    running++
    let finishDelivery: (() => void) | undefined
    let delivery: Promise<void> | undefined
    try {
      if (key !== undefined) {
        const previous = deliveries.get(key)
        if (previous) await previous
        delivery = new Promise<void>(resolve => { finishDelivery = resolve })
        deliveries.set(key, delivery)
      }
      const request = generationTail.then(async () => {
        const context = key === undefined ? undefined : contexts.get(key)
        const history = context && context.until > Date.now() ? context.exchanges : []
        const result = await generate({
          text, ...(quote && { quote }), ...(history.length && { history }),
          ...(photoId && { photoId }), ...(voice && { voice }), ...(document && { document }),
        })
        return { result, history }
      })
      generationTail = request.then(() => {}, () => {})
      const { result, history } = await request
      const response = Array.from(result.trim()).slice(0, MAX_ANSWER_LENGTH).join('')
      if (!response) return
      await answer(queryId, response)
      if (key !== undefined) {
        forget(key)
        if (contexts.size >= MAX_CONTEXTS) forget(contexts.keys().next().value!)
        const exchanges = [...history.slice(1 - MAX_EXCHANGES), {
          request: text.slice(0, MAX_CONTEXT_FIELD_LENGTH),
          ...(quote && { quote: quote.slice(0, MAX_CONTEXT_FIELD_LENGTH) }),
          answer: response.slice(0, MAX_CONTEXT_FIELD_LENGTH),
        }]
        const timer = setTimeout(() => forget(key), CONTEXT_TTL_MS)
        timer.unref()
        contexts.set(key, { exchanges, until: Date.now() + CONTEXT_TTL_MS, timer })
      }
      return 'answered'
    } finally {
      finishDelivery?.()
      if (key !== undefined && deliveries.get(key) === delivery) deliveries.delete(key)
      running--
      // A transport failure can mean Telegram already accepted the answer.
      queries.confirm(queryId)
    }
  }
}
