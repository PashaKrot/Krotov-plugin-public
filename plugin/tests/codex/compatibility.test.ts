import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sideQuestion, sideReply } from '../../src/codex/side-reply.js'
import { legacyCommand } from '../../src/codex/legacy-command.js'
import { assessPolicy, policyHookOutput } from '../../src/codex/legacy-policy.js'

test('preserves YAML denies, confirm overrides and restrictions on patch paths', () => {
  const policy = `version: 1
default_tier: allow
deny:
  bash_patterns: ["git push --force"]
  write_paths: ["**/secrets/**"]
confirm:
  bash_patterns: ["custom-deploy"]
confirm_overrides:
  builtin_rules: ["git push"]
`
  const call = (command: string) => assessPolicy(policy, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } })
  expect(call('git push --force').tier).toBe('deny')
  expect(call('git push origin main').tier).toBe('allow')
  expect(call('custom-deploy').tier).toBe('confirm')
  expect(assessPolicy(policy, { hook_event_name: 'PreToolUse', tool_name: 'apply_patch',
    tool_input: { command: '*** Begin Patch\n*** Update File: /work/secrets/test\n*** End Patch' } }).tier).toBe('deny')
  expect(policyHookOutput(false)).toHaveProperty('hookSpecificOutput.permissionDecision', 'deny')
})

test('uses the operator-selected policy scope and declines invalid YAML safely', () => {
  const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'printf audit' } }
  const policy = 'version: 1\ndefault_tier: allow\nscopes:\n  strict:\n    deny:\n      bash_patterns: ["printf audit"]\n'
  expect(assessPolicy(policy, input).tier).toBe('allow')
  expect(assessPolicy(policy, input, 'strict').tier).toBe('deny')
  expect(assessPolicy('scopes: [', input).tier).toBe('deny')
})

test('checks patch targets relative to the hook cwd, including rename destinations', () => {
  const cwd = join(tmpdir(), 'krot-policy-workspace')
  const policy = [
    'version: 1', 'default_tier: allow', 'deny:',
    '  write_paths: [' + JSON.stringify(join(cwd, 'blocked.txt')) + ']',
    'confirm:', '  write_paths: [' + JSON.stringify(join(cwd, 'review.txt')) + ']',
  ].join('\n')
  const patch = (...changes: string[]) => assessPolicy(policy, {
    hook_event_name: 'PreToolUse', tool_name: 'apply_patch', cwd,
    tool_input: { command: ['*** Begin Patch', ...changes, '*** End Patch'].join('\n') },
  })
  expect(patch('*** Update File: ' + join(cwd, 'blocked.txt')).tier).toBe('deny')
  expect(patch('*** Update File: blocked.txt').tier).toBe('deny')
  expect(patch('*** Delete File: sub/../blocked.txt').tier).toBe('deny')
  expect(patch('*** Update File: note.txt', '*** Move to: blocked.txt').tier).toBe('deny')
  expect(patch('  *** Add File: blocked.txt  ', '+test').tier).toBe('deny')
  expect(patch('*** Update File: note.txt', '@@', ' *** Update File: blocked.txt', '-old', '+new').tier).toBe('allow')
  expect(patch('*** Add File: review.txt').tier).toBe('confirm')
  expect(patch('*** Add File: note.txt').tier).toBe('allow')
  expect(assessPolicy(policy, {
    hook_event_name: 'PreToolUse', tool_name: 'apply_patch',
    tool_input: { command: '*** Begin Patch\n*** Update File: blocked.txt\n*** End Patch' },
  }).tier).toBe('deny')
})

test('either path spelling can match an explicit allow before falling back to the default', () => {
  const cwd = join(tmpdir(), 'krot-policy-workspace')
  const patch = (path: string) => ({
    hook_event_name: 'PreToolUse', tool_name: 'apply_patch', cwd,
    tool_input: { command: '*** Begin Patch\n*** Update File: ' + path + '\n*** End Patch' },
  })
  const policy = [
    'version: 1', 'default_tier: confirm', 'allow:', '  tools: [apply_patch]',
    '  write_paths: ["relative.txt", ' + JSON.stringify(join(cwd, 'absolute.txt')) + ']',
  ].join('\n')
  expect(assessPolicy(policy, patch('relative.txt')).tier).toBe('allow')
  expect(assessPolicy(policy, patch('absolute.txt')).tier).toBe('allow')
  expect(assessPolicy(policy, patch('unlisted.txt')).tier).toBe('confirm')
})

test('the installed hook never offers a Telegram button for an explicit deny', async () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-policy-hook-'))
  const fixtureKey = randomUUID().replaceAll('-', '')
  let requests = 0
  const endpoint = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req) {
      expect(req.headers.get('Authorization')).toBe('Bearer ' + fixtureKey)
      requests += 1
      return Response.json({ decision: 'accept' })
    },
  })
  try {
    const policy = join(root, 'rules.yaml')
    const token = join(root, 'fixture-key')
    writeFileSync(policy, [
      'version: 1', 'default_tier: allow',
      'deny:', '  bash_patterns: ["printf STOP_FOR_TEST"]',
      'confirm:', '  bash_patterns: ["printf ASK_FOR_TEST"]',
    ].join('\n'))
    writeFileSync(token, fixtureKey, { mode: 0o600 })
    const script = fileURLToPath(new URL('../../scripts/codex-permission-hook.ts', import.meta.url))
    const runHook = async (command: string) => {
      const proc = Bun.spawn([process.execPath, script, policy, String(endpoint.port), token, 'main'], {
        cwd: root,
        stdin: Buffer.from(JSON.stringify({
          hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: root,
        })),
        stdout: 'pipe',
      })
      const out = await new Response(proc.stdout).json()
      expect(await proc.exited).toBe(0)
      return out
    }
    expect(await runHook('printf STOP_FOR_TEST')).toHaveProperty('hookSpecificOutput.permissionDecision', 'deny')
    expect(requests).toBe(0)
    expect(await runHook('printf ASK_FOR_TEST')).toEqual({})
    expect(requests).toBe(1)
  } finally {
    endpoint.stop(true)
    rmSync(root, { force: true, recursive: true })
  }
})

test('protects the installer service from direct stop or restart commands', () => {
  const policy = 'version: 1\ndefault_tier: allow'
  const verdict = (command: string) => assessPolicy(policy, {
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command },
  })
  expect(verdict('systemctl --user restart krotov-telegram.service')).toMatchObject({
    tier: 'deny', matchedRule: 'builtin:deny:own-channel',
  })
  expect(verdict('systemctl --user stop unrelated.service').tier).toBe('allow')
})

test('only eligible standalone questions can get a tool-free side reply', async () => {
  expect(sideQuestion('Отдельный вопрос: что такое JSON?')).toBe('что такое JSON?')
  expect(sideQuestion('Что такое JSON?')).toBe('Что такое JSON?')
  expect(sideQuestion('Поправь код. Что такое JSON?')).toBeUndefined()
  expect(await sideReply('что такое JSON?', [], async () => '{"answer":"Формат обмена данными."}')).toBe('Формат обмена данными.')
  expect(await sideReply('что мы остановили?', [], async () => '{"answer":""}')).toBeUndefined()
})

test('a configured legacy command expands arguments as text and rejects paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'krot-command-'))
  try {
    mkdirSync(join(root, 'team'))
    writeFileSync(join(root, 'team', 'report.md'), '---\ndescription: Report\n---\nСделай отчёт для $ARGUMENTS.')
    expect(legacyCommand(root, 'team:report', 'команды поддержки')).toBe('Сделай отчёт для команды поддержки.')
    expect(legacyCommand(root, '../report', '')).toBeUndefined()
  } finally { rmSync(root, { force: true, recursive: true }) }
})
