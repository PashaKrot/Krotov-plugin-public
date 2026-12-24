import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SendMessageOpts, TelegramApi } from '../../src/channel/tools.js'
import { plannedTextParts } from '../../src/codex/reply-delivery.js'
import { createLogger } from '../../src/log.js'
import { Outbox } from '../../src/safety/outbox.js'
import { createRichLatch } from '../../src/safety/rich-latch.js'
import { createSafeTelegramApi } from '../../src/safety/safe-telegram-api.js'

const log = createLogger('test')
const protectedValues = ['fixture-&-value']

test('Telegram masks a value split across HTML formatting and numeric entities', async () => {
  const outgoing: string[] = []
  const raw = {
    async sendMessage(_chat: string, text: string) { outgoing.push(text); return { message_id: 1 } },
    async editMessageText(_chat: string, _id: number, text: string) { outgoing.push(text) },
  } as unknown as TelegramApi
  const api = createSafeTelegramApi(raw, log, protectedValues)
  const text = '<b>Header</b> fixture-<i>&#x26;</i>-value'
  await api.sendMessage('test-chat', text, { parse_mode: 'HTML' })
  await api.editMessageText('test-chat', 1, text, { parse_mode: 'HTML' })
  expect(outgoing).toEqual(['<b>Header</b> [REDACTED]', '<b>Header</b> [REDACTED]'])
})

test('Telegram drops HTML links with protected targets and keeps the remaining formatting', async () => {
  const outgoing: string[] = []
  const raw = {
    async sendMessage(_chat: string, text: string) { outgoing.push(text); return { message_id: 1 } },
  } as unknown as TelegramApi
  const api = createSafeTelegramApi(raw, log, protectedValues)
  await api.sendMessage('test-chat', '<b>Start</b> <a href="https://example.com/?value=fixture-&#38;-value">link</a>',
    { parse_mode: 'HTML' })
  await api.sendMessage('test-chat', '<b>Start</b> <a href="https://example.com/?value=fixture-%26-value">link</a>',
    { parse_mode: 'HTML' })
  expect(outgoing).toEqual(['<b>Start</b> link', '<b>Start</b> link'])
})

test('a masked MarkdownV2 message is sent using its sanitized HTML format', async () => {
  const outgoing: Array<{ text: string; mode: SendMessageOpts['parse_mode'] }> = []
  const raw = {
    async sendMessage(_chat: string, text: string, opts: SendMessageOpts) {
      outgoing.push({ text, mode: opts.parse_mode })
      return { message_id: 1 }
    },
  } as unknown as TelegramApi
  const api = createSafeTelegramApi(raw, log, ['fixture-value'])
  await api.sendMessage('test-chat', String.raw`*Start* fixture\-__value__`, { parse_mode: 'MarkdownV2' })
  expect(outgoing).toEqual([{ text: '<b>Start</b> [REDACTED]', mode: 'HTML' }])
})

test('unsupported MarkdownV2 syntax is sent literally so Telegram cannot combine hidden pieces', async () => {
  const outgoing: Array<{ text: string; mode: SendMessageOpts['parse_mode'] }> = []
  const raw = {
    async sendMessage(_chat: string, text: string, opts: SendMessageOpts) {
      outgoing.push({ text, mode: opts.parse_mode })
      return { message_id: 1 }
    },
  } as unknown as TelegramApi
  const api = createSafeTelegramApi(raw, log, ['fixture-value'])
  const source = String.raw`>fixture\-value`
  await api.sendMessage('test-chat', source, { parse_mode: 'MarkdownV2' })
  expect(outgoing).toEqual([{ text: source, mode: undefined }])
})

test('Rich replies use the guarded fallback when a rendered value requires masking', async () => {
  const sends: string[] = []
  const raw = {
    async sendRichMessage(_chat: string, markdown: string) { sends.push(markdown); return { message_id: 7 } },
  } as unknown as TelegramApi
  const api = createSafeTelegramApi(raw, log, protectedValues, createRichLatch())
  expect(await api.sendRichMessage('test-chat', 'fixture-**&**-value', {})).toEqual({ fallback: true })
  const alsoProtected = createSafeTelegramApi(raw, log, ['demo-value'], createRichLatch())
  expect(await alsoProtected.sendRichMessage('test-chat', '[demo-**value**](https://example.com)', {}))
    .toEqual({ fallback: true })
  expect(await alsoProtected.sendRichMessage('test-chat', String.raw`demo\-value`, {})).toEqual({ fallback: true })
  expect(await alsoProtected.sendRichMessage('test-chat', 'demo&#45;value', {})).toEqual({ fallback: true })
  expect(await api.sendRichMessage('test-chat', '**Safe** status', {})).toEqual({ message_id: 7 })
  expect(sends).toEqual(['**Safe** status'])
})

test('a saved delivery masks across chunk boundaries while keeping its receipt indexes', () => {
  const saved = ['<b>Header</b> fixture-', '<i>&amp;</i>-value']
  const part = plannedTextParts({
    replyPart: () => undefined,
    replyPlan: () => saved,
    setReplyPlan: () => {},
  }, 7, '', protectedValues)
  expect(part).toHaveLength(2)
  expect(part.join('')).toContain('[REDACTED]')
  expect(part.join('')).not.toContain('fixture-')
  expect(part.join('')).not.toContain('-value')
})

test('a resumed delivery keeps its actual sent prefix and avoids completing a second protected value', () => {
  const saved = ['fixture-', 'value']
  const safe = plannedTextParts({
    replyPart: (_id, key) => key === 'text:0' ? 'sent' : undefined,
    replyPlan: () => saved,
    setReplyPlan: () => {},
  }, 7, '', ['fixture-value', 'fixture-[REDACTED]'])
  expect(safe).toEqual(['fixture-', '…[REDACTED]'])
})

test('outbox remasks recovered queued parts together immediately before delivery', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'krot-outbox-masking-'))
  const outgoing: string[] = []
  const opts = { parse_mode: 'HTML' } as const
  const sendFn = async (_chat: string, text: string, _opts: SendMessageOpts) => {
    outgoing.push(text)
    return { message_id: outgoing.length }
  }
  try {
    const old = new Outbox({ stateDir, log, sendFn, now: () => 0 })
    old.enqueue('test-chat', 'before fixture-', opts, 5)
    old.enqueue('test-chat', '<i>&amp;</i>-value after', opts, 5)
    const current = new Outbox({ stateDir, log, sendFn, redactWith: protectedValues })
    await current.flushDue(5_000)
    expect(outgoing.join('')).toContain('[REDACTED]')
    expect(outgoing.join('')).not.toContain('fixture-')
    expect(outgoing.join('')).not.toContain('-value')
    expect(current.size()).toBe(0)
  } finally { rmSync(stateDir, { recursive: true, force: true }) }
})

test('a restored queue retains the first receipt metadata when a masked part becomes empty', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'krot-outbox-quote-'))
  const outgoing: Array<[string, number | undefined, string | undefined]> = []
  try {
    const options = { stateDir, log, now: () => 0,
      async sendFn() { return { message_id: 1 } },
      onDelivered(item: { text: string; opts: SendMessageOpts; question?: { snippet: string } }) {
        outgoing.push([item.text, item.opts.reply_to_message_id, item.question?.snippet])
      },
    }
    const old = new Outbox(options)
    old.enqueue('test-chat', 'fixture-', { reply_to_message_id: 3 }, 0, { code: 'A', snippet: 'Question' })
    old.enqueue('test-chat', 'value and more', {}, 0)
    old.enqueue('other-chat', 'ABCDEFGHIJKL', {}, 0)
    old.enqueue('other-chat', 'MNOPQRSTUVWX', {}, 0)
    await new Outbox({ ...options, redactWith: ['fixture-value'] }).flushDue(0)
    expect(outgoing).toEqual([['[REDACTED] and more', 3, 'Question'],
      ['ABCDEFGHIJKL', undefined, undefined], ['MNOPQRSTUVWX', undefined, undefined]])
  } finally { rmSync(stateDir, { recursive: true, force: true }) }
})
