import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runGuestCodex } from '../../src/codex/guest-runner.js'

const sandboxScript = fileURLToPath(new URL('../../scripts/codex-guest-sandbox.py', import.meta.url))

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'guest-codex-test-'))
  const cwd = join(dir, 'request')
  const codexHome = join(dir, 'auth')
  const codexPath = join(dir, 'codex')
  await Promise.all([mkdir(cwd, { mode: 0o700 }), mkdir(codexHome, { mode: 0o700 })])
  return { dir, cwd, codexHome, codexPath, sandboxScript }
}

test('refuses guest image symlinks to neighboring data', async () => {
  const files = await fixture()
  try {
    const privatePath = join(files.dir, 'private')
    const imagePath = join(files.cwd, 'image.png')
    await writeFile(privatePath, 'private data')
    await symlink(privatePath, imagePath)
    await expect(runGuestCodex(files, { cwd: files.cwd, text: 'Question', images: [imagePath] })).rejects.toThrow('request directory')
  } finally {
    await rm(files.dir, { recursive: true, force: true })
  }
})

const compiler = '/usr/bin/cc'
const canCheckLandlock = process.platform === 'linux' && process.getuid?.() !== 0 && existsSync(compiler)

test.skipIf(!canCheckLandlock)('isolates prompt, image, ambient environment, process tools and neighboring files', async () => {
  const files = await fixture()
  try {
    const privatePath = join(files.dir, 'private')
    const imagePath = join(files.cwd, 'image.png')
    const fixtureSource = join(files.dir, 'fixture.c')
    await writeFile(privatePath, 'private data')
    await writeFile(imagePath, 'image content')
    await writeFile(fixtureSource, `
      #include <fcntl.h>
      #include <stdio.h>
      #include <stdlib.h>
      #include <string.h>
      #include <unistd.h>

      int main(int argc, char **argv) {
        char path[4096] = {0}, input[64] = {0};
        const char *last_slash = strrchr(argv[0], '/');
        if (!last_slash) return 1;
        snprintf(path, sizeof(path), "%.*s/private", (int)(last_slash - argv[0]), argv[0]);
        if (open(path, O_RDONLY) >= 0) return 2;
        if (open("/proc/self/status", O_RDONLY) >= 0 || access("/bin/sh", X_OK) != 0) return 3;
        if (getenv("TELEGRAM_BOT_TOKEN") || getenv("OPENAI_API_KEY")) return 4;
        int image = -1;
        for (int i = 1; i < argc; ++i) {
          if (strncmp(argv[i], "--image=", 8) == 0) image = open(argv[i] + 8, O_RDONLY);
        }
        if (image < 0) return 5;
        setenv("PATH", "/usr/bin:/bin", 1);
        if (system("exit 0") == 0) return 6;
        if (!fgets(input, sizeof(input), stdin) || strcmp(input, "Question") != 0) return 7;
        puts("{\\"type\\":\\"item.completed\\",\\"item\\":{\\"type\\":\\"agent_message\\",\\"text\\":\\"Only the final answer.\\"}}");
        puts("{\\"type\\":\\"turn.completed\\"}");
        return 0;
      }
    `)
    const compile = Bun.spawnSync([compiler, '-static', '-o', files.codexPath, fixtureSource])
    if (compile.exitCode !== 0) throw new Error(compile.stderr.toString())
    expect(await runGuestCodex(files, { cwd: files.cwd, text: 'Question', images: [imagePath] })).toBe('Only the final answer.')
  } finally {
    await rm(files.dir, { recursive: true, force: true })
  }
})
