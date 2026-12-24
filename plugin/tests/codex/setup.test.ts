import { afterEach, expect, test } from 'bun:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { resolveCodexApprovalSettings, RuntimeEnvSchema } from '../../src/config.js'

const source = resolve(import.meta.dir, '../../..')
const temporary: string[] = []
const token = '123456789:setup_fixture_token'
const pairCode = 'krotov-12345678-4321-1234-4321-123456789abc'

function command(cwd: string, env: NodeJS.ProcessEnv, ...cmd: string[]) {
  const result = Bun.spawnSync(cmd, { cwd, env, stdout: 'pipe', stderr: 'pipe' })
  return { code: result.exitCode, text: result.stdout.toString() + result.stderr.toString() }
}

function checkout() {
  const root = mkdtempSync(join(tmpdir(), 'krotov-setup-test-'))
  temporary.push(root)
  const repo = join(root, 'repo with spaces')
  const bin = join(root, 'bin')
  const home = join(root, 'home')
  mkdirSync(join(repo, 'plugin/scripts'), { recursive: true })
  mkdirSync(join(repo, 'examples'))
  mkdirSync(bin)
  mkdirSync(home)
  for (const file of ['install.sh', 'update.sh', 'plugin/scripts/setup-common.sh', 'examples/AGENTS.md', 'examples/ADMIN.md']) {
    if (existsSync(join(source, file))) cpSync(join(source, file), join(repo, file))
  }
  writeFileSync(join(repo, '.gitignore'), 'plugin/.env\nplugin/node_modules/\n')
  writeFileSync(join(repo, 'plugin/bun.lock'), 'fixture')
  const env = {
    PATH: bin + ':/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local/state'), TELEGRAM_BOT_TOKEN: token, SETUP_CALLS: join(root, 'calls'),
    GIT_AUTHOR_NAME: 'Setup test', GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'Setup test', GIT_COMMITTER_EMAIL: 'test@example.test',
  }
  const stub = (name: string, body: string) => writeFileSync(join(bin, name), '#!/usr/bin/env bash\n' + body + '\n', { mode: 0o700 })
  stub('bun', `printf 'bun %s\\n' "$*" >> "$SETUP_CALLS"
if [[ "$*" == *' test' && -f broken ]]; then exit 8; fi
if [[ "$*" == *'run doctor' && -v FAIL_DOCTOR ]]; then exit 9; fi
if [[ "$*" == --env-file* && "$1" != --env-file=* ]]; then exit 13; fi`)
  stub('codex', 'exit 0')
  // The host running an update may be in different groups than our fixture.
  stub('id', 'if [[ $1 == -Gn ]]; then echo users; else exec /usr/bin/id "$@"; fi')
  stub('curl', `printf 'curl\\n' >> "$SETUP_CALLS"
input=$(cat)
[[ "$*" != *"setup_fixture_token"* ]] || exit 10
case "$input" in
  *getMe*) printf '%s\\n' '{"ok":true,"result":{"id":123456789,"username":"setup_test_bot","first_name":"Личный помощник"}}' ;;
  *getWebhookInfo*) printf '%s\\n' '{"ok":true,"result":{"url":""}}' ;;
  *getUpdates*) printf '%s\\n' '{"ok":true,"result":[{"message":{"text":"${pairCode}","from":{"id":17,"is_bot":false},"chat":{"id":31,"type":"group"}}},{"message":{"text":"${pairCode}","from":{"id":42,"is_bot":false},"chat":{"id":42,"type":"private"}}}]}' ;;
  *) exit 11 ;;
esac`)
  stub('systemctl', 'printf \'systemctl %s\\n\' "$*" >> "$SETUP_CALLS"')
  stub('loginctl', 'printf \'loginctl %s\\n\' "$*" >> "$SETUP_CALLS"')
  const git = (...args: string[]) => {
    const result = command(repo, env, 'git', ...args)
    if (result.code !== 0) throw Error(result.text)
    return result.text.trim()
  }
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git('commit', '-qm', 'initial')
  return { root, repo, env, git, home }
}

afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('login suggestions use the agent name and skip occupied users and groups without installing', () => {
  const { root, repo, env, home } = checkout()
  writeFileSync(join(root, 'bin/getent'), `#!/bin/bash
case "$1/$2" in
  passwd/root|passwd/luna-fixture|group/luna-fixture-2) exit 0 ;;
  passwd/unavailable) exit 3 ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 })
  const suggest = (name: string) => command(repo, env, 'bash', './install.sh', '--suggest-user', '--agent-name', name)
  for (const [name, login] of [
    ['Феникс', 'feniks'], ['Луна fixture', 'luna-fixture-3'], ['ROOT', 'root-2'], ['🛰️ North  Star!', 'north-star'],
    ['42 Бота', 'agent-42-bota'], ['A'.repeat(50), 'a'.repeat(32)],
  ] as const) {
    const result = suggest(name)
    expect(result.code, result.text).toBe(0)
    // The host may already have the example agent's home directory.
    if (existsSync(join('/home', login))) {
      expect(result.text.trim()).not.toBe(login)
      expect(result.text.trim()).toMatch(/^[a-z][a-z0-9-]{0,28}-[0-9]+$/)
    } else {
      expect(result.text.trim()).toBe(login)
    }
  }
  expect(suggest('✨').code).not.toBe(0)
  expect(suggest('unavailable').code).not.toBe(0)
  expect(command(repo, env, 'bash', './install.sh', '--suggest-user').code).not.toBe(0)
  expect(existsSync(join(repo, 'plugin/.env'))).toBe(false)
  expect(existsSync(join(home, '.config'))).toBe(false)
  expect(existsSync(env.SETUP_CALLS)).toBe(false)
})

test('a chosen service login must match the effective account before setup touches Telegram or systemd', () => {
  const { repo, env, home } = checkout()
  const current = command(repo, env, 'id', '-un').text.trim()
  const other = current === 'luna' ? 'nova' : 'luna'
  const install = (login: string) => command(repo, env, 'bash', './install.sh',
    '--non-interactive', '--service-user', login, '--agent-name', 'Феникс', '--owner-id', '42', '--start')
  for (const login of [other, 'root', '../unsafe', 'two names']) {
    const failed = install(login)
    expect(failed.code).not.toBe(0)
    expect(failed.text).toContain('Linux')
    expect(failed.text).not.toContain(token)
  }
  expect(existsSync(join(repo, 'plugin/.env'))).toBe(false)
  expect(existsSync(join(home, '.config'))).toBe(false)
  expect(existsSync(env.SETUP_CALLS)).toBe(false)
  const result = install(current)
  expect(result.code, result.text).toBe(0)
  expect(readFileSync(env.SETUP_CALLS, 'utf8')).toContain('loginctl enable-linger ' + current)
  expect(readFileSync(join(repo, 'plugin/.env'), 'utf8')).toContain('KROT_CODEX_AGENT_NAME="Феникс"')
})

function interactiveInstall(repo: string, env: NodeJS.ProcessEnv, answers: string, known = false) {
  const cmd = 'bash ./install.sh --owner-id 42' + (known ? ' --agent-name "Полярная звезда"' : '')
  const result = Bun.spawnSync(['script', '-E', 'never', '-qec', cmd, '/dev/null'], {
    cwd: repo, env, stdin: Buffer.from(answers), stdout: 'pipe', stderr: 'pipe', timeout: 5000,
  })
  const text = result.stdout.toString() + result.stderr.toString()
  expect(text).not.toContain('Логин Linux')
  expect(text).not.toContain('Для новой учётной записи')
  expect(text).not.toContain(token)
  expect(result.exitCode, text).toBe(0)
  return text
}

test('first install asks only for the agent name and preserves the profile on repeat', () => {
  const { repo, env, home } = checkout()
  const first = interactiveInstall(repo, { ...env, TELEGRAM_BOT_TOKEN: '' }, 'Полярная звезда\n' + token + '\n')
  expect(first.match(/Как будут звать вашего агента\?/g)).toHaveLength(1)
  const file = join(repo, 'plugin/.env')
  const saved = readFileSync(file, 'utf8')
  expect(saved).toContain('KROT_CODEX_AGENT_NAME="Полярная звезда"')
  const profile = join(home, 'krotov-workspace/AGENTS.md')
  expect(readFileSync(profile, 'utf8')).toContain('Твоё имя — Полярная звезда.')
  const repeat = interactiveInstall(repo, env, '\n')
  expect(repeat).not.toContain('Как будут звать')
  expect(readFileSync(file, 'utf8')).toBe(saved)
})

test('a known name goes straight into the profile without another question', () => {
  const { repo, env, home } = checkout()
  const text = interactiveInstall(repo, { ...env, TELEGRAM_BOT_TOKEN: '' }, token + '\n', true)
  expect(text).not.toContain('Как будут звать')
  expect(readFileSync(join(home, 'krotov-workspace/AGENTS.md'), 'utf8')).toContain('Твоё имя — Полярная звезда.')
})

test('Enter uses the existing Telegram display name in the profile', () => {
  const { repo, env, home } = checkout()
  interactiveInstall(repo, { ...env, TELEGRAM_BOT_TOKEN: '' }, '\n' + token + '\n')
  expect(readFileSync(join(home, 'krotov-workspace/AGENTS.md'), 'utf8')).toContain('Твоё имя — Личный помощник.')
})

test('an available Telegram token provides the name without prompting', () => {
  const { repo, env, home } = checkout()
  const text = interactiveInstall(repo, env, '\n')
  expect(text).not.toContain('Как будут звать')
  expect(readFileSync(join(home, 'krotov-workspace/AGENTS.md'), 'utf8')).toContain('Твоё имя — Личный помощник.')
})

test('install configures a private owner and checks doctor without starting the bot by default', () => {
  const { repo, env, home } = checkout()
  const name = 'Полярная звезда / R&D'
  const invocation = ['bash', './install.sh', '--non-interactive', '--owner-id', '987654321', '--agent-name', name]
  const result = command(repo, env, ...invocation)
  expect(result.code, result.text).toBe(0)
  expect(result.text).not.toContain(token)
  const file = join(repo, 'plugin/.env')
  const saved = readFileSync(file, 'utf8')
  expect(saved).toContain('TELEGRAM_EXPECTED_BOT_ID=123456789')
  expect(saved).toContain('TELEGRAM_ALLOWED_CHAT_IDS=987654321')
  expect(saved).toContain(`KROT_CODEX_AGENT_NAME="${name}"`)
  expect(statSync(file).mode & 0o777).toBe(0o600)
  const calls = readFileSync(env.SETUP_CALLS, 'utf8')
  expect(calls).toContain('run doctor')
  expect(calls).not.toContain('enable --now')
  expect(readFileSync(join(home, '.config/systemd/user/krotov-telegram.service'), 'utf8')).toContain(repo)
  const profile = join(home, 'krotov-workspace/AGENTS.md')
  const installed = readFileSync(profile, 'utf8')
  expect(installed).toContain(`Твоё имя — ${name}.`)
  expect(installed).toContain('## Согласованная работа')
  expect(installed).toContain('## Ответы в Telegram')
  expect(installed).not.toContain('{{AGENT_NAME}}')
  expect(statSync(profile).mode & 0o777).toBe(0o600)
  writeFileSync(profile, 'A custom profile\n')
  const repeated = command(repo, { ...env, TELEGRAM_BOT_TOKEN: 'bad' }, ...invocation)
  expect(repeated.code, repeated.text).toBe(0)
  expect(readFileSync(file, 'utf8')).toBe(saved)
  expect(readFileSync(profile, 'utf8')).toBe('A custom profile\n')
})

test('new roles start without cards, preserve isolation and never upgrade an existing account', () => {
  for (const role of ['assistant', 'admin', ''] as const) {
    const { repo, env, home } = checkout()
    const install = (...args: string[]) => command(repo, env, 'bash', './install.sh', '--non-interactive',
      '--owner-id', '42', '--agent-name', 'Луна', ...args)
    const first = install(...(role ? ['--profile', role] : []))
    expect(first.code, first.text).toBe(0)
    const file = join(repo, 'plugin/.env')
    const saved = readFileSync(file, 'utf8')
    const settings = resolveCodexApprovalSettings(RuntimeEnvSchema.parse(
      Object.fromEntries(saved.trim().split('\n').map(line => line.split('=')))))
    expect(settings.approvalsEnabled).toBe(false)
    expect(settings.sandbox).toBe(role ? 'danger-full-access' : 'workspace-write')
    expect(settings.proxy).toBe(role === 'admin' ? '/usr/libexec/krotov-plugin/codex-root-relay.py' : undefined)
    expect(settings.unattended).toBe(role === 'admin')
    const instructions = readFileSync(join(home, 'krotov-workspace/AGENTS.md'), 'utf8')
    expect(instructions.includes('assistant-control.py')).toBe(role === 'admin')
    expect(install('--profile', role === 'admin' ? 'assistant' : 'admin').code).not.toBe(0)
    expect(install().code).toBe(0)
    expect(readFileSync(file, 'utf8')).toBe(saved)
  }
})

test('setup rejects role confusion and never starts the admin bridge on failed doctor', () => {
  const { repo, env } = checkout()
  const run = (...args: string[]) => command(repo, { ...env, FAIL_DOCTOR: '1' }, 'bash', './install.sh',
    '--non-interactive', '--owner-id', '42', '--start', ...args)
  for (const bad of [['--profile', 'other'], ['--profile', 'assistant', '--profile', 'admin'],
    ['--profile', 'admin', '--approval-mode', 'risky'], ['--approval-mode', 'standard']]) {
    expect(run(...bad).code).not.toBe(0)
    expect(existsSync(env.SETUP_CALLS)).toBe(false)
  }
  expect(run('--profile', 'admin').code).not.toBe(0)
  expect(readFileSync(env.SETUP_CALLS, 'utf8')).not.toContain('systemctl')
})

test('a fresh assistant does not inherit membership of a privileged service group', () => {
  const { root, repo, env } = checkout()
  writeFileSync(join(root, 'bin/id'), '#!/bin/bash\nif [[ $1 == -Gn ]]; then echo "users sudo"; else exec /usr/bin/id "$@"; fi\n', { mode: 0o700 })
  const result = command(repo, env, 'bash', './install.sh', '--profile', 'assistant', '--non-interactive', '--owner-id', '42')
  expect(result.code).not.toBe(0)
  expect(result.text).toContain('sudo')
  expect(existsSync(env.SETUP_CALLS)).toBe(false)
  expect(existsSync(join(repo, 'plugin/.env'))).toBe(false)
})

test('a fresh installation preserves the profile already present in the selected workspace', () => {
  const { root, repo, env } = checkout()
  const workspace = join(root, 'existing workspace')
  mkdirSync(workspace)
  const profile = join(workspace, 'AGENTS.md')
  writeFileSync(profile, 'Свой профиль\n', { mode: 0o640 })
  const result = command(repo, env, 'bash', './install.sh', '--non-interactive', '--owner-id', '42', '--workspace', workspace)
  expect(result.code, result.text).toBe(0)
  expect(readFileSync(profile, 'utf8')).toBe('Свой профиль\n')
  expect(statSync(profile).mode & 0o777).toBe(0o640)
})

test('an agent can pair a new bot without requesting an ID and opt into service startup', () => {
  const { root, repo, env } = checkout()
  const secret = join(root, 'token')
  writeFileSync(secret, token + '\n', { mode: 0o600 })
  const result = command(repo, { ...env, TELEGRAM_BOT_TOKEN: '' }, 'bash', './install.sh',
    '--non-interactive', '--token-file', secret, '--pair-code', pairCode, '--start')
  expect(result.code, result.text).toBe(0)
  expect(result.text).not.toContain(token)
  const saved = readFileSync(join(repo, 'plugin/.env'), 'utf8')
  expect(saved).toContain('TELEGRAM_ALLOWED_USER_IDS=42')
  expect(saved).toContain('KROT_CODEX_AGENT_NAME="Личный помощник"')
  const calls = readFileSync(env.SETUP_CALLS, 'utf8')
  expect(calls).toContain('loginctl enable-linger')
  expect(calls).toContain('systemctl --user enable --now krotov-telegram.service')
})

test('installation dry-run leaves the checkout and home untouched', () => {
  const { repo, env, home } = checkout()
  const result = command(repo, env, 'bash', './install.sh', '--dry-run')
  expect(result.code, result.text).toBe(0)
  expect(existsSync(join(repo, 'plugin/.env'))).toBe(false)
  expect(existsSync(join(home, '.config'))).toBe(false)
  expect(existsSync(env.SETUP_CALLS)).toBe(false)
})

test('update validates upstream in isolation and leaves the checkout untouched on failing tests', () => {
  const { root, repo, env, git } = checkout()
  const remote = join(root, 'remote.git')
  const publisher = join(root, 'publisher')
  git('init', '--bare', '-q', '-b', 'main', remote)
  git('remote', 'add', 'origin', remote)
  git('push', '-qu', 'origin', 'main')
  git('clone', '-q', remote, publisher)
  const old = git('rev-parse', 'HEAD')
  const saved = 'KROT_CODEX_PROXY=/usr/libexec/example-relay\nKROT_CODEX_PROXY_APPROVAL_POLICY=never\n'
  writeFileSync(join(repo, 'plugin/.env'), saved, { mode: 0o600 })
  const publish = (...args: string[]) => {
    const result = command(publisher, env, 'git', ...args)
    if (result.code !== 0) throw Error(result.text)
    return result.text.trim()
  }
  writeFileSync(join(publisher, 'plugin/broken'), 'test failure')
  publish('add', '.')
  publish('commit', '-qm', 'failing release')
  publish('push', '-q')
  const failed = command(repo, env, 'bash', './update.sh')
  expect(failed.code).not.toBe(0)
  expect(git('rev-parse', 'HEAD')).toBe(old)
  expect(existsSync(join(repo, 'plugin/broken'))).toBe(false)
  publish('rm', '-q', 'plugin/broken')
  publish('commit', '-qm', 'working release')
  publish('push', '-q')
  const doctorFailure = command(repo, { ...env, FAIL_DOCTOR: '1' }, 'bash', './update.sh')
  expect(doctorFailure.code).not.toBe(0)
  expect(git('rev-parse', 'HEAD')).toBe(old)
  const working = command(repo, env, 'bash', './update.sh')
  expect(working.code, working.text).toBe(0)
  expect(git('rev-parse', 'HEAD')).toBe(publish('rev-parse', 'HEAD'))
  expect(readFileSync(join(repo, 'plugin/.env'), 'utf8')).toBe(saved)
  expect(readFileSync(env.SETUP_CALLS, 'utf8')).not.toContain('systemctl')
})
