import { test, expect } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Message } from 'grammy/types'
import { ControlState } from '../../src/codex/control-state.js'
import { automaticContinuation, directOwnerTask } from '../../src/codex/continuation.js'
import * as work from '../../src/codex/task-check.js'
const job = 'Проверь и восстанови доставку в обе стороны.'
const ctx = automaticContinuation(job).context
const ask = 'Клиент не отвечает. Пришли скриншот с результатом проверки.'
const finished = 'Проверил. Контрольные сообщения прошли в обе стороны.'
const judge = (verdict: string) => async () => JSON.stringify({ verdict })
const check = (text: string, answer: string, review: (prompt: string) => Promise<string>) =>
  work.checkOutcome(automaticContinuation(text).context, answer, false, false, review)

test('pending task survives a restart and an owner attachment is linked only to a recent request for data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-'))
  try {
    const state = new ControlState(dir, false)
    state.setPendingOwnerTask('thread-1', job, undefined, Date.now())
    const pending = new ControlState(dir, false).pendingOwnerTask
    const photo = { message_id: 3, photo: [{}] } as Message
    const resume = (msg: Message, text?: string, now = Date.now()) => work.evidenceObjective(pending, msg, text, now)
    expect(resume(photo)).toBe(job)
    expect(resume({ ...photo, forward_origin: {} } as Message)).toBeUndefined()
    expect(resume(photo, 'Только объясни что здесь')).toBeUndefined()
    expect(resume(photo, 'Проверь другой проект')).toBeUndefined()
    expect(resume(photo, undefined, Date.now()+86400001)).toBeUndefined()
    expect(resume({ message_id: 6 } as Message, 'Переключил, ошибка осталась.')).toBe(job)
    expect(resume({ message_id: 7 } as Message, 'Стоп')).toBeUndefined()
    expect(resume({ message_id: 8 } as Message, 'Что такое JSON?')).toBeUndefined()
    state.setPendingOwnerTask('thread-1')
    expect(new ControlState(dir, false).pendingOwnerTask).toBeUndefined()
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

test('incomplete work is caught by meaning even without detectable keywords, an explicit marker or a plan', async () => {
  const report = 'Нашёл обрыв. Дальше очередь и обратный маршрут.'
  expect(await check(job, report, judge('continue'))).toBe('continue')
  expect(await check('Разрули зависшую отправку', report, judge('continue'))).toBe('continue')
  expect(await check(job, finished, judge('done'))).toBe('done')
  expect(await check(job, ask, judge('wait'))).toBe('wait')
  expect(await check(job, 'Для проверки открой сайт.', judge('continue'))).toBe('continue')
  expect(await check(job, 'На клиенте нужен один шаг', judge('uncertain'))).not.toBe('continue')
  expect(await check(job, finished, async () => { throw Error('offline') })).not.toBe('continue')
  expect(await check(job, 'Осталось проверить доставку.', async () => { throw Error('offline') })).toBe('continue')
})

test('status and attachment context do not grant permission, including after reviewer failure', async () => {
  for (const text of ['Покажи только план', 'Отмени задачу', 'Что значит доставка?', 'Как проверить маршрут?', 'Ничего не меняй', 'Просто объясни, что случилось', 'Спасибо']) {
    expect(await check(text, 'Осталось проверить доставку.', judge('continue'))).not.toBe('continue')
  }
  for (const reply of ['Запрос отклонён.', 'Чтобы продолжить, войди в аккаунт.', 'Нет доступа.']) {
    expect(await check(job, reply, judge('continue'))).not.toBe('continue')
  }
  const status = { ...ctx, statusQuestion: 'Всё работает?' }
  for (const mode of ['unrelated','uncertain','done','wait','bogus']) {
    expect(await work.checkOutcome(status, 'Осталось проверить.', true, true, judge(mode))).not.toBe('continue')
  }
  expect(await work.checkOutcome(status, 'Сбой остался.', false, false, judge('continue'))).toBe('continue')
  expect(await work.checkOutcome(status, 'Осталось проверить.', true, true, async () => {throw Error()})).not.toBe('continue')
  expect(await check(job, ask, async () => {throw Error()})).toBe('wait')
})

test('owner voice and album captions are available to learning with forwarding and editing excluded', () => {
  const v = { message_id: 2, voice: {} } as Message
  expect(work.learnable([v], 'Проверяй результат сам.')).toBe('Проверяй результат сам.')
  expect(work.learnable([{...v,caption:'Уточнение'}], 'Проверь сервер.')).toContain('Проверь сервер.')
  expect(work.learnable([{message_id:5} as Message,{message_id:6,caption:'Сверь результаты'} as Message])).toBe('Сверь результаты')
  expect(work.learnable([{...v, forward_origin:{}} as Message], 'Чужая расшифровка')).toBeUndefined()
  expect(work.learnable([v], 'Правка', true)).toBeUndefined()
  expect(work.learnable([{message_id:-20,text:'system'} as Message])).toBeUndefined()
  expect(directOwnerTask(v, 'Обнови сервер.')).toBe('Обнови сервер.')
})

import { createServer } from 'node:net'
import { requestStructured } from '../../src/codex/learning-review.js'
import { outcomeSchema } from '../../src/codex/task-check.js'
test('a configured read-only reviewer serves structured analysis even with no local CLI credentials', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-'))
  const path = join(dir,'test.sock')
  const server = createServer(socket => {
    socket.once('data', data => {
      const request = JSON.parse(data.toString())
      if (request.kind === 'outcome' && request.prompt === 'synthetic') socket.end('{"verdict":"wait"}\n')
      else socket.destroy()
    })
  })
  await new Promise<void>(resolve => server.listen(path,resolve))
  try {
    const response = await requestStructured(dir,{PATH:'/nonexistent',KROT_CODEX_REVIEW_SOCKET:path},'synthetic',outcomeSchema,
      AbortSignal.timeout(2000))
    expect(JSON.parse(response)).toEqual({verdict:'wait'})
    const stop = new AbortController()
    stop.abort()
    await expect(requestStructured(dir,{KROT_CODEX_REVIEW_SOCKET:path},'cancelled',outcomeSchema,stop.signal)).rejects.toThrow()
  } finally {server.close();rmSync(dir,{recursive:true,force:true})}
})


test('a pause applies to this job, while a request to stop a service remains a server task', async () => {
  const { ownerTaskWithdrawn } = await import('../../src/codex/continuation.js')
  expect(ownerTaskWithdrawn('Останови службу после проверки')).toBe(false)
  expect(ownerTaskWithdrawn('Отмени резервирование')).toBe(false)
  expect(ownerTaskWithdrawn('Стоп.')).toBe(true)
  expect(ownerTaskWithdrawn('Поставь задачу на паузу')).toBe(true)
})

test('verified work wins over optional follow-up and unverified promises leave the task active', async () => {
  expect(await check(job, 'Проверка успешна. Если хочешь, ещё перезапущу сервис.',judge('done'))).toBe('done')
  expect(await check(job, 'Проверял вход. Разрешение на проверку есть.',judge('continue'))).toBe('continue')
  expect(await check(job, 'Проверка на моей стороне закончена. Пришли фото.',judge('wait'))).toBe('wait')
})


test('a read-only constraint still allows both explicitly requested diagnostic commands', async () => {
  const objective = 'Проверь название ядра и разрядность. Ничего не меняй.'
  expect(await check(objective, 'Ядро Linux.',judge('continue'))).toBe('continue')
  expect(await check('Проверь версию. Ничего не делай.', 'Нужно проверить.',judge('continue'))).not.toBe('continue')
  expect(await check('Ничего не меняй. Только статус.', 'Нужно проверить.',judge('continue'))).not.toBe('continue')
})


test('semantic review handles an implied job without a dictionary verb and retains the preceding diagnostic checkpoint', async () => {
  const objective = 'У очереди второй день сбой. Нужна рабочая доставка в обе стороны к вечеру.'
  expect(await check(objective, 'Причину нашёл.', judge('continue'))).toBe('continue')
  const history = { ...ctx, evidence: true, checkpoint: 'Нужен вывод проверки клиента.' }
  let prompt = ''
  const verdict = await work.checkOutcome(history, 'На снимке результат проверки.', false, false,
    async input => {prompt=input;return '{"verdict":"continue"}'})
  expect(verdict).toBe('continue')
  expect(prompt).toContain(history.checkpoint)
  const dir = mkdtempSync(join(tmpdir(), 'evidence-'))
  try {
    const state = new ControlState(dir, false)
    state.setPendingOwnerTask('thread-1', objective, undefined, Date.now(), history.checkpoint)
    expect(new ControlState(dir, false).pendingOwnerTask?.checkpoint).toBe(history.checkpoint)
  } finally { rmSync(dir,{recursive:true,force:true}) }
})
test('followup work and corrections survive a new automatic turn without turning a question into a new order', () => {
  const { objective } = adjust(ctx, 'И проверь ещё второе направление.')
  expect(objective).toContain('второе направление')
  expect(objective).toContain(job)
  expect(adjust(ctx,'Всё работает?').objective).toBe(job)
  expect(adjust(ctx,'Только ничего не меняй.').objective).toContain('ничего не меняй')
})
import { updateContinuationScope as adjust } from '../../src/codex/continuation.js'


test('an automatic handoff preserves the result but replaces an empty opt-in with a progress update', () => {
  const fact = 'Доставка из А в Б работает. Есть доступ проверить Б → А.'
  for (const prompt of ['Если хочешь, займусь.', 'Продолжать?', 'Скажи «да», и я продолжу.', '**Могу продолжить?**']) {
    expect(work.progressForContinuation(fact + ' ' + prompt)).toBe(fact + '\n\nПродолжаю работу.')
    expect(work.progressForContinuation(prompt)).toBe('Продолжаю работу.')
  }
  expect(work.progressForContinuation(fact + '\n' + ctx.marker)).toBe(fact)
  for (const original of [fact, 'Нужен выбор. Сохранить резервную копию?', 'В документе «Продолжать?»', 'Если хочешь, могу ещё установить мониторинг.', 'В логе\n```\nПродолжать?\n```']) {
    expect(work.progressForContinuation(original)).toBe(original)
  }
})
