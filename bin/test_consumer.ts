import { execa } from 'execa'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { copyFile, mkdtemp, rm, symlink, unlink } from 'node:fs/promises'

// Pin the API starter so changes to the application do not break unrelated PRs.
const revision = '05b2d41b595c62b10e07006a79a63e9f2a471a63'
const dependency = process.argv[2]
const root = await mkdtemp(join(tmpdir(), 'assembler-consumer-'))
try {
  await execa('git', [
    'clone',
    '--depth=1',
    `--revision=${revision}`,
    'https://github.com/adonisjs/starter-kits.git',
    root,
  ])
  const cwd = join(root, 'api')
  const { stdout: tarball } = await execa('npm', ['pack', '--silent', '--pack-destination', root], {
    cwd: new URL('../', import.meta.url),
  })
  const packages = [`../${tarball}`, '@adonisjs/core@7.7.3', dependency]
  await execa('npm', ['install', '--ignore-scripts', '--no-save', ...packages], { cwd })

  if (dependency.startsWith('tsrs@')) {
    // Core cannot select tsrs yet. Make accidental fallback to the starter's tsc fail.
    const tsc = join(cwd, 'node_modules/.bin/tsc')
    await unlink(tsc)
    await symlink(process.execPath, tsc)
    await copyFile(new URL('../.github/build_tsrs.ts', import.meta.url), join(cwd, 'build_tsrs.ts'))
    await execa(process.execPath, ['--import=@poppinss/ts-exec', 'build_tsrs.ts'], {
      cwd,
      stdio: 'inherit',
    })
  } else {
    await execa(process.execPath, ['ace', 'build', '--package-manager=npm'], {
      cwd,
      stdio: 'inherit',
    })
  }

  const { stdout } = await execa(
    process.execPath,
    ['--env-file=.env.example', 'build/ace.js', 'list:routes', '--json'],
    {
      cwd,
      env: { APP_KEY: randomBytes(32).toString('hex'), APP_URL: 'http://localhost:3333' },
    }
  )
  const [domain] = JSON.parse(stdout)
  assert.ok(
    domain.routes.some((route: { pattern: string }) => route.pattern === '/api/v1/auth/login')
  )
} finally {
  await rm(root, { recursive: true, force: true })
}
