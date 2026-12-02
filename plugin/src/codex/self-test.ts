import { randomUUID } from 'node:crypto'
import { open, unlink } from 'node:fs/promises'
import { join } from 'node:path'

import { maskDiagnostic } from './error-log.js'
import { CodexRpc, object } from './rpc.js'

type Outcome = { status: 'ok' | 'error' | 'skip'; detail: string }
export type SelfTestResult = Outcome & { name: string }

interface SelfTestOptions {
  config: (signal: AbortSignal) => void | Promise<void>
  getMe: (signal: AbortSignal) => Promise<{ id: number }>
  expectedBotId: number
  codexHandshake: (signal: AbortSignal) => Promise<void>
  hooks?: (signal: AbortSignal) => Promise<Outcome>
  stateDir: string
  signal?: AbortSignal
  timeoutMs?: number
}

const passed = (detail: string): Outcome => ({ status: 'ok', detail })
const failed = (detail: string): Outcome => ({ status: 'error', detail })

async function check(options: SelfTestOptions, name: string, failure: string,
  run: (signal: AbortSignal) => Promise<Outcome>): Promise<SelfTestResult> {
  const deadline = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal
  const timer = setTimeout(() => deadline.abort(), options.timeoutMs ?? 8000)
  const { promise, reject } = Promise.withResolvers<never>()
  const interrupt = () => reject(signal.reason)
  signal.addEventListener('abort', interrupt, { once: true })
  try {
    signal.throwIfAborted()
    return { name, ...await Promise.race([promise, run(signal)]) }
  } catch {
    const detail = deadline.signal.aborted ? 'Время проверки истекло.' : signal.aborted ? 'Проверка отменена.' : failure
    return { name, status: 'error', detail }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', interrupt)
  }
}

async function probeStateDirectory(stateDir: string, signal: AbortSignal): Promise<void> {
  const path = join(stateDir, `.self-test-${randomUUID()}`)
  const file = await open(path, 'wx+', 0o600)
  try {
    signal.throwIfAborted()
    const value = Buffer.from('ok\n')
    await file.writeFile(value)
    signal.throwIfAborted()
    const readback = Buffer.alloc(value.length)
    const { bytesRead } = await file.read(readback, 0, readback.length, 0)
    if (bytesRead !== value.length || !readback.equals(value)) throw new Error('State probe readback failed')
  } finally {
    try { await file.close() } finally { await unlink(path) }
  }
}

export function runSelfTests(options: SelfTestOptions): Promise<SelfTestResult[]> {
  return Promise.all([
    check(options, 'Настройки', 'Не удалось прочитать настройки окружения или config.json.', async signal => {
      await options.config(signal)
      return passed('Настройки моста разобраны.')
    }),
    check(options, 'Telegram API', 'Не удалось выполнить getMe.', async signal => {
      const bot = await options.getMe(signal)
      return bot.id === options.expectedBotId ? passed('Токен принадлежит ожидаемому боту.') :
        failed('ID бота отличается от ожидаемого ID (TELEGRAM_EXPECTED_BOT_ID).')
    }),
    check(options, 'Codex App Server', 'Не удалось установить пробное соединение с App Server.', async signal => {
      await options.codexHandshake(signal)
      return passed('Пробное соединение с App Server установлено.')
    }),
    check(options, 'Хуки Codex', 'Не удалось получить список хуков от App Server.', async signal =>
      options.hooks ? options.hooks(signal) : {
        status: 'skip', detail: 'Проверка требует KROT_CODEX_HOOKS=1 и прямого подключения к App Server.',
      }),
    check(options, 'Каталог состояния', 'Не удалось записать, прочитать или удалить пробный файл.', async signal => {
      await probeStateDirectory(options.stateDir, signal)
      return passed('Пробный файл записан, прочитан и удалён.')
    }),
  ])
}

type CodexCommand = readonly [string, ...string[]]

async function withProbeConnection<T>(workspace: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
  run: (rpc: CodexRpc) => Promise<T>, command?: CodexCommand): Promise<T> {
  signal.throwIfAborted()
  const rpc = new CodexRpc(workspace, env, () => undefined, () => undefined, command)
  const abort = () => rpc.close()
  signal.addEventListener('abort', abort, { once: true })
  try {
    await rpc.initialize()
    signal.throwIfAborted()
    return await run(rpc)
  } finally {
    signal.removeEventListener('abort', abort)
    rpc.close()
  }
}

/** Use a disposable connection without opening a thread or sending a turn. */
export function probeCodexHandshake(workspace: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
  command?: CodexCommand): Promise<void> {
  return withProbeConnection(workspace, env, signal, async () => undefined, command)
}

export function checkCodexHooks(response: unknown): Outcome {
  const { data } = object(response)
  if (!Array.isArray(data) || !data.length) return failed('App Server вернул неполный список хуков.')
  let enabled = 0
  for (const entry of data.map(object)) {
    if (!Array.isArray(entry.hooks) || !Array.isArray(entry.errors)) return failed('App Server вернул неполный список хуков.')
    if (entry.errors.length) return failed('App Server сообщил об ошибках загрузки хуков.')
    for (const hook of entry.hooks.map(object)) {
      if (hook.enabled === false) continue
      if (hook.enabled !== true || (hook.trustStatus !== 'managed' && hook.trustStatus !== 'trusted')) {
        return failed('У одного или нескольких хуков Codex не подтверждено доверие.')
      }
      enabled++
    }
  }
  return enabled ? passed('App Server подтвердил доверие к включённым хукам.') : failed('App Server не обнаружил включённых хуков.')
}

export function probeCodexHooks(workspace: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<Outcome> {
  return withProbeConnection(workspace, env, signal, async rpc => checkCodexHooks(await rpc.request('hooks/list', {})))
}

export function formatSelfTests(results: readonly SelfTestResult[], secrets: readonly string[]): string {
  const icons = { ok: '✅', error: '❌', skip: '⏭' }
  const count = (status: SelfTestResult['status']) => results.filter(result => result.status === status).length
  return maskDiagnostic([
    `🧪 Тесты моста · прошли ${count('ok')} · ошибок ${count('error')} · пропущено ${count('skip')}`,
    ...results.map(({ name, status, detail }) => `${icons[status]} ${name} — ${detail}`),
  ].join('\n'), secrets)
}
