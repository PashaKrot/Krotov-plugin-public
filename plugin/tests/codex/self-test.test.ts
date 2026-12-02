import { expect, test } from 'bun:test'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { checkCodexHooks, formatSelfTests, probeCodexHandshake, runSelfTests } from '../../src/codex/self-test.js'

test('smoke tests compare the expected bot and clean up their state file', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'krot-self-test-'))
  try {
    const results = await runSelfTests({
      config: () => undefined,
      getMe: async () => ({ id: 42 }),
      expectedBotId: 42,
      codexHandshake: async () => undefined,
      stateDir,
    })

    expect(results.map(({ name, status }) => [name, status])).toEqual([
      ['Настройки', 'ok'], ['Telegram API', 'ok'], ['Codex App Server', 'ok'], ['Хуки Codex', 'skip'],
      ['Каталог состояния', 'ok'],
    ])
    expect(await readdir(stateDir)).toEqual([])
    expect(formatSelfTests(results, [])).toContain('⏭ Хуки Codex')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('smoke test failures are independent and timeout aborts the hanging request', async () => {
  const secret = 'fixture-only-sensitive-value'
  let aborted = false
  const results = await runSelfTests({
    config: () => { throw new Error(secret) },
    getMe: async () => ({ id: 42 }),
    expectedBotId: 24,
    codexHandshake: signal => new Promise(() => {
      signal.addEventListener('abort', () => { aborted = true }, { once: true })
    }),
    hooks: async () => ({ status: 'ok', detail: 'Хуки активны.' }),
    stateDir: join(tmpdir(), crypto.randomUUID(), 'missing'),
    timeoutMs: 30,
  })

  expect(results.map(result => result.status)).toEqual(['error', 'error', 'error', 'ok', 'error'])
  expect(results[1]?.detail).toContain('ожидаемого ID')
  expect(results[2]?.detail).toContain('Время проверки истекло')
  expect(aborted).toBe(true)
  expect(formatSelfTests(results, [])).not.toContain(secret)
})

test('Codex handshake initializes a disposable RPC connection', async () => {
  const command = [process.execPath, '-e', `
    import { createInterface } from 'node:readline'
    for await (const line of createInterface({ input: process.stdin })) {
      const request = JSON.parse(line)
      if (request.method === 'initialize') {
        console.log(JSON.stringify({ id: request.id, result: {} }))
      } else if (request.method !== 'initialized') {
        process.exit(1)
      }
    }
  `] as const

  await expect(probeCodexHandshake(process.cwd(), process.env, AbortSignal.timeout(2000), command)).resolves.toBeUndefined()
})

test('hook smoke check reports only enabled, trusted hooks and ignores disabled records', () => {
  const response = (hooks: unknown[], errors: unknown[] = []) => ({ data: [{ hooks, warnings: [], errors }] })

  expect(checkCodexHooks(response([{ enabled: true, trustStatus: 'managed' }, { enabled: false }])).status).toBe('ok')
  expect(checkCodexHooks(response([{ enabled: true, trustStatus: 'untrusted' }])).status).toBe('error')
  expect(checkCodexHooks(response([{ enabled: true }])).status).toBe('error')
  expect(checkCodexHooks(response([], ['configuration failed'])).status).toBe('error')
  expect(checkCodexHooks(response([{ enabled: false }])).status).toBe('error')
  expect(checkCodexHooks({}).status).toBe('error')
})
