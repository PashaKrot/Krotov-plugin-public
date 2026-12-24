import { spawn } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'

export interface GuestCodexOptions {
  codexPath: string
  codexHome: string
  sandboxScript: string
  model?: string
}

export interface GuestCodexInput {
  cwd: string
  text: string
  images?: readonly string[]
}

const TIMEOUT_MS = 75_000
const MAX_OUTPUT_BYTES = 512 * 1024
const DISABLED_FEATURES = [
  'apps', 'browser_use', 'browser_use_external', 'browser_use_full_cdp_access',
  'code_mode', 'collaboration_modes', 'computer_use', 'goals', 'hooks',
  'image_generation', 'multi_agent', 'multi_agent_v2', 'plugin_sharing',
  'plugins', 'remote_plugin', 'shell_tool', 'skill_mcp_dependency_install',
  'skill_search', 'sleep_tool', 'sqlite', 'tool_call_mcp_elicitation',
  'tool_suggest', 'unified_exec', 'view_image',
]

function isWithin(candidate: string, directory: string): boolean {
  const rel = relative(directory, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

function parseAnswer(jsonl: string): string {
  let answer = ''
  let completed = false
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue
    const event = JSON.parse(line)
    if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
      answer = event.item.text.trim()
    }
    if (event.type === 'turn.failed') throw new Error('Guest Codex turn failed.')
    if (event.type === 'turn.completed') completed = true
  }
  if (!completed || !answer) throw new Error('Guest Codex returned no finished answer.')
  return answer
}

export async function runGuestCodex(options: GuestCodexOptions, input: GuestCodexInput): Promise<string> {
  const { codexPath, sandboxScript } = options
  if (![codexPath, sandboxScript, options.codexHome, input.cwd].every(isAbsolute)) {
    throw new Error('Guest Codex paths must be absolute.')
  }
  const [cwd, codexHome] = await Promise.all([realpath(input.cwd), realpath(options.codexHome)])
  const ownerHome = process.env.HOME
  const ownerCodexHome = process.env.CODEX_HOME ?? (ownerHome && `${ownerHome}/.codex`)
  for (const path of [ownerCodexHome, ownerHome]) {
    if (!path) continue
    const resolved = await realpath(path).catch(() => undefined)
    if (resolved && (isWithin(resolved, codexHome) || isWithin(resolved, cwd) ||
        (path === ownerCodexHome && (isWithin(codexHome, resolved) || isWithin(cwd, resolved))))) {
      throw new Error('Guest execution requires a dedicated credential directory.')
    }
  }
  const images = await Promise.all((input.images ?? []).map(async (path) => {
    const resolved = await realpath(path)
    if (resolved === cwd || !isWithin(resolved, cwd) || !(await stat(resolved)).isFile()) {
      throw new Error('Guest image must be a file in the request directory.')
    }
    return resolved
  }))
  const args = [
    '-I', sandboxScript, codexPath, cwd, codexHome,
    'exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
    '--sandbox', 'read-only', '--cd', cwd, '--json', '--color', 'never',
    '-c', 'approval_policy="never"', '-c', 'cli_auth_credentials_store="file"',
    '-c', 'web_search="disabled"', '-c', 'shell_environment_policy.inherit="none"',
    ...DISABLED_FEATURES.flatMap((feature) => ['--disable', feature]),
    ...(options.model ? ['--model', options.model] : []),
    ...images.map((image) => `--image=${image}`),
    '-',
  ]
  const output = await new Promise<string>((resolve, reject) => {
    const proc = spawn('/usr/bin/python3', args, {
      cwd,
      env: { LANG: 'C.UTF-8' },
      detached: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const chunks: Buffer[] = []
    let bytes = 0
    const terminate = (reason: string) => {
      if (proc.pid !== undefined) {
        try { process.kill(-proc.pid, 'SIGKILL') } catch {}
      }
      reject(new Error(reason))
    }
    const timer = setTimeout(() => terminate('Guest Codex request timed out.'), TIMEOUT_MS)
    proc.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > MAX_OUTPUT_BYTES) terminate('Guest Codex output exceeded its limit.')
      else chunks.push(chunk)
    })
    proc.stdin.on('error', () => terminate('Guest Codex could not read the request.'))
    proc.on('error', () => {
      clearTimeout(timer)
      reject(new Error('Guest Codex could not start.'))
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'))
      else reject(new Error(`Guest Codex exited with status ${code ?? 'unknown'}.`))
    })
    proc.stdin.end(input.text)
  })
  return parseAnswer(output)
}
