/*
 * @adonisjs/assembler
 *
 * (c) AdonisJS
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

import ts from 'typescript'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '@japa/runner'
import { mkdtemp } from 'node:fs/promises'
import { FileSystem } from '@japa/file-system'
import string from '@poppinss/utils/string'

import { Bundler, SUPPORTED_PACKAGE_MANAGERS } from '../index.ts'
import { readTsConfig } from '../src/utils.ts'

test.group('Bundler', () => {
  test('reject unsafe output directories before running hooks or deleting files', async ({
    assert,
    fs,
  }) => {
    await fs.createJson('tsconfig.json', { compilerOptions: { outDir: '.' } })
    await fs.create('index.ts', 'export const value = 42')

    const bundler = new Bundler(fs.baseUrl, ts, {
      hooks: {
        init: [
          async () => ({
            default: () => {
              throw new Error('Init hooks must not run with an unsafe output directory')
            },
          }),
        ],
      },
    })
    bundler.ui.switchMode('raw')

    await assert.rejects(
      () => bundler.bundle(true, 'npm'),
      /It must not be the application root or one of its parent directories/
    )
    await assert.fileExists('index.ts')
    await assert.fileExists('tsconfig.json')
  })

  test('reject an unknown compiler before cleaning the output directory', async ({
    assert,
    fs,
  }) => {
    await fs.createJson('tsconfig.json', { compilerOptions: { outDir: 'build' } })
    await fs.create('build/index.js', 'previous build')
    const bundler = new Bundler(fs.baseUrl, {})

    await assert.rejects(
      // @ts-expect-error JavaScript callers can pass an invalid compiler.
      () => bundler.bundle(true, 'npm', { compiler: 'tsr' }),
      /Unsupported compiler "tsr"/
    )
    await assert.fileExists('build/index.js')
  })

  test('fail and clean up when the compiler is missing, even when ignoring type errors', async ({
    assert,
    cleanup,
  }) => {
    // Isolate the app from both the checkout's node_modules/.bin and global compilers.
    const app = new FileSystem(await mkdtemp(join(tmpdir(), 'assembler-')))
    cleanup(() => app.cleanup())
    const path = process.env.PATH
    cleanup(() => {
      process.env.PATH = path
    })
    process.env.PATH = ''

    await app.createJson('tsconfig.json', { compilerOptions: { outDir: 'build' } })
    await app.create('index.ts', 'export const value = 42')
    const bundler = new Bundler(app.baseUrl, {
      hooks: {
        buildStarting: [async () => ({ default: () => app.create('build/asset.txt', 'asset') })],
      },
    })
    bundler.ui.switchMode('raw')
    assert.isFalse(await bundler.bundle(false, 'npm', { compiler: 'tsrs' }))
    assert.isFalse(await app.exists('build'))
  })

  test('should copy metafiles to the build directory', async ({ assert, fs }) => {
    await Promise.all([
      fs.create(
        'tsconfig.json',
        JSON.stringify({ compilerOptions: { outDir: 'build', skipLibCheck: true } })
      ),
      fs.create('adonisrc.ts', 'export default {}'),
      fs.create('package.json', '{}'),
      fs.create('package-lock.json', '{}'),

      fs.create('resources/js/app.ts', ''),
      fs.create('resources/views/app.edge', ''),
      fs.create('resources/views/foo.edge', ''),
      fs.create('resources/views/nested/bar.edge', ''),
      fs.create('resources/views/nested/baz.edge', ''),
    ])

    const bundler = new Bundler(fs.baseUrl, {
      suites: [],
      metaFiles: [
        {
          pattern: 'resources/views/**/*.edge',
          reloadServer: false,
        },
      ],
    })

    bundler.ui.switchMode('raw')
    await bundler.bundle(true, 'npm')

    await Promise.all([
      assert.fileExists('./build/resources/views/app.edge'),
      assert.fileExists('./build/resources/views/foo.edge'),
      assert.fileExists('./build/resources/views/nested/bar.edge'),
      assert.fileExists('./build/resources/views/nested/baz.edge'),
      assert.fileExists('./build/package.json'),
      assert.fileExists('./build/adonisrc.js'),
      assert.fileExists('./build/package-lock.json'),
    ])
  })

  test('should copy metafiles even if lock file is missing', async ({ assert, fs }) => {
    await Promise.all([
      fs.create(
        'tsconfig.json',
        JSON.stringify({ compilerOptions: { outDir: 'build', skipLibCheck: true } })
      ),
      fs.create('adonisrc.ts', 'export default {}'),
      fs.create('package.json', '{}'),

      fs.create('resources/views/app.edge', ''),
    ])

    const bundler = new Bundler(fs.baseUrl, ts, {
      suites: [],
      metaFiles: [
        {
          pattern: 'resources/views/**/*.edge',
          reloadServer: false,
        },
      ],
    })

    bundler.ui.switchMode('raw')
    await bundler.bundle(true, 'npm')

    await Promise.all([
      assert.fileExists('./build/resources/views/app.edge'),
      assert.fileExists('./build/package.json'),
      assert.fileExists('./build/adonisrc.js'),
    ])
  })

  test('use npm by default if not specified', async ({ assert, fs }) => {
    await Promise.all([
      fs.create(
        'tsconfig.json',
        JSON.stringify({ compilerOptions: { outDir: 'build', skipLibCheck: true } })
      ),
      fs.create('adonisrc.ts', 'export default {}'),
      fs.create('package.json', '{}'),
      fs.create('package-lock.json', '{}'),
    ])

    const bundler = new Bundler(fs.baseUrl, ts, {
      suites: [],
      metaFiles: [
        {
          pattern: 'resources/views/**/*.edge',
          reloadServer: false,
        },
      ],
    })

    bundler.ui.switchMode('raw')
    await bundler.bundle(true)

    await Promise.all([
      assert.fileExists('./build/package.json'),
      assert.fileExists('./build/package-lock.json'),
    ])
  })

  test('detect package manager if not specified', async ({ assert, fs }) => {
    await Promise.all([
      fs.create(
        'tsconfig.json',
        JSON.stringify({ compilerOptions: { outDir: 'build', skipLibCheck: true } })
      ),
      fs.create('adonisrc.ts', 'export default {}'),
      fs.create('package.json', '{}'),
      fs.create('pnpm-lock.yaml', '{}'),
    ])

    const bundler = new Bundler(fs.baseUrl, ts, {
      suites: [],
      metaFiles: [
        {
          pattern: 'resources/views/**/*.edge',
          reloadServer: false,
        },
      ],
    })

    bundler.ui.switchMode('raw')
    await bundler.bundle(true)

    await Promise.all([
      assert.fileExists('./build/package.json'),
      assert.fileExists('./build/pnpm-lock.yaml'),
    ])
  })

  test('detect bun and copy its text lockfile', async ({ assert, fs }) => {
    await Promise.all([
      fs.create(
        'tsconfig.json',
        JSON.stringify({ compilerOptions: { outDir: 'build', skipLibCheck: true } })
      ),
      fs.create('adonisrc.ts', 'export default {}'),
      fs.create('package.json', '{}'),
      fs.create('bun.lock', '{}'),
    ])

    const bundler = new Bundler(fs.baseUrl, ts, { suites: [] })
    bundler.ui.switchMode('raw')
    await bundler.bundle(true)

    await assert.fileExists('./build/bun.lock')
  })

  for (const packageManager of [
    {
      name: 'nub',
      lockFile: 'nub.lock',
      installCommand: 'nub install --prod',
    },
    {
      name: 'aube',
      lockFile: 'aube-lock.yaml',
      installCommand: 'aube install --prod',
    },
  ] as const) {
    test(`detect ${packageManager.name} and copy its lockfile`, async ({ assert, fs }) => {
      await Promise.all([
        fs.create(
          'tsconfig.json',
          JSON.stringify({ compilerOptions: { outDir: 'build', skipLibCheck: true } })
        ),
        fs.create('adonisrc.ts', 'export default {}'),
        fs.create('package.json', '{}'),
        fs.create(packageManager.lockFile, '{}'),
      ])

      const bundler = new Bundler(fs.baseUrl, ts, { suites: [] })
      bundler.ui.switchMode('raw')
      await bundler.bundle(true)

      await Promise.all([
        assert.fileExists('./build/package.json'),
        assert.fileExists(`./build/${packageManager.lockFile}`),
      ])
      assert.equal(
        SUPPORTED_PACKAGE_MANAGERS[packageManager.name].installCommand,
        packageManager.installCommand
      )
    })
  }

  test('treat pnpm projects managed by Rush as pnpm builds', async ({ assert, fs }) => {
    await Promise.all([
      fs.create(
        'tsconfig.json',
        JSON.stringify({ compilerOptions: { outDir: 'build', skipLibCheck: true } })
      ),
      fs.create('adonisrc.ts', 'export default {}'),
      fs.create('package.json', '{}'),
      fs.create('rush.json', '{}'),
      fs.create('pnpm-lock.yaml', '{}'),
    ])

    const bundler = new Bundler(fs.baseUrl, ts, { suites: [] })
    bundler.ui.switchMode('raw')
    await bundler.bundle(true)

    assert.equal(bundler.packageManager, 'pnpm')
    await assert.fileExists('./build/pnpm-lock.yaml')
  })

  test('detect yarn@berry and move all its files if not specified', async ({ assert, fs }) => {
    await Promise.all([
      fs.create(
        'tsconfig.json',
        JSON.stringify({ compilerOptions: { outDir: 'build', skipLibCheck: true } })
      ),
      fs.create('adonisrc.ts', 'export default {}'),
      fs.create('package.json', '{ "packageManager": "yarn@4.2.1" }'),
      fs.create('yarn.lock', '{}'),
      fs.create('.yarnrc.yml', '{}'),
      fs.create('.yarn/install-state.gz', '{}'),
    ])

    const bundler = new Bundler(fs.baseUrl, ts, {
      suites: [],
      metaFiles: [
        {
          pattern: 'resources/views/**/*.edge',
          reloadServer: false,
        },
      ],
    })

    bundler.ui.switchMode('raw')
    await bundler.bundle(true)

    await Promise.all([
      assert.fileExists('./build/package.json'),
      assert.fileExists('./build/yarn.lock'),
      assert.fileExists('./build/.yarnrc.yml'),
      assert.fileExists('./build/.yarn/install-state.gz'),
    ])
  })

  test('remove @poppinss/ts-exec reference in compiled ace.js file', async ({ assert, fs }) => {
    await Promise.all([
      fs.create('ace.js', 'foo'),
      fs.create(
        'tsconfig.json',
        JSON.stringify({ compilerOptions: { outDir: 'build', skipLibCheck: true } })
      ),
      fs.create('adonisrc.ts', 'export default {}'),
      fs.create('package.json', '{}'),
      fs.create('package-lock.json', '{}'),
    ])

    const bundler = new Bundler(fs.baseUrl, ts, { suites: [] })
    bundler.ui.switchMode('raw')
    await bundler.bundle()

    const aceFile = await fs.contents('./build/ace.js')
    assert.notInclude(aceFile, '@poppinss/ts-exec')
  })

  test('execute hooks', async ({ assert, fs }) => {
    assert.plan(2)

    await Promise.all([
      fs.create(
        'tsconfig.json',
        JSON.stringify({ compilerOptions: { outDir: 'build', skipLibCheck: true } })
      ),
      fs.create('adonisrc.ts', 'export default { hooks: { onBuildStarting: [() => {}] } }'),
      fs.create('package.json', '{}'),
      fs.create('package-lock.json', '{}'),
    ])

    const bundler = new Bundler(fs.baseUrl, ts, {
      hooks: {
        buildStarting: [
          async () => ({
            default: () => {
              assert.isTrue(true)
            },
          }),
        ],
        buildFinished: [
          async () => ({
            default: () => {
              assert.isTrue(true)
            },
          }),
        ],
      },
    })

    bundler.ui.switchMode('raw')
    await bundler.bundle()
  })

  test('build typescript project', async ({ assert, fs }) => {
    await Promise.all([
      fs.create(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            outDir: 'build',
            skipLibCheck: true,
            target: 'ESNext',
            module: 'NodeNext',
            lib: ['ESNext'],
          },
        })
      ),
      fs.create('adonisrc.ts', 'export default {}'),
      fs.create('index.ts', 'export default function main() {}'),
      fs.createJson('package.json', {
        type: 'module',
      }),
      fs.create('package-lock.json', '{}'),
    ])

    const bundler = new Bundler(fs.baseUrl, ts, {})
    bundler.ui.switchMode('raw')
    await bundler.bundle(true, 'npm')

    await Promise.all([
      assert.fileExists('./build/adonisrc.js'),
      assert.fileExists('./build/index.js'),
      assert.fileExists('./build/package.json'),
      assert.fileExists('./build/package-lock.json'),
    ])
    await assert.fileContains('./build/index.js', 'export default function main() { }')
  })

  test('handle type errors with stopOnError={stopOnError} and noEmitOnError={noEmitOnError}')
    .with([
      { stopOnError: true, noEmitOnError: false, success: false },
      { stopOnError: true, noEmitOnError: true, success: false },
      { stopOnError: false, noEmitOnError: false, success: true },
      { stopOnError: false, noEmitOnError: true, success: false },
    ])
    .run(async ({ assert, fs }, { stopOnError, noEmitOnError, success }) => {
      await fs.createJson('tsconfig.json', {
        compilerOptions: { outDir: 'build', noEmitOnError, skipLibCheck: true },
      })
      await fs.create('index.ts', 'export const value: number = "invalid"')
      await fs.createJson('package.json', { type: 'module' })

      const bundler = new Bundler(fs.baseUrl, ts, {})
      bundler.ui.switchMode('raw')
      assert.strictEqual(await bundler.bundle(stopOnError, 'npm'), success)
      if (success) {
        await assert.fileExists('build/index.js')
      } else {
        await assert.dirNotExists('build')
      }
    })

  test('generator index file', async ({ assert, fs }) => {
    await Promise.all([
      fs.create(
        'tsconfig.json',
        JSON.stringify({ compilerOptions: { outDir: 'build', skipLibCheck: true } })
      ),
      fs.create('adonisrc.ts', 'export default { hooks: { onBuildStarting: [() => {}] } }'),
      fs.create('package.json', '{}'),
      fs.create('package-lock.json', '{}'),
    ])

    const bundler = new Bundler(fs.baseUrl, ts, {
      hooks: {
        init: [
          async () => ({
            default: (_, __, indexGenerator) => {
              indexGenerator.add('controllers', {
                as: 'barrelFile',
                output: '.adonisjs/server/controllers.ts',
                exportName: 'controllers',
                source: 'app/controllers',
                importAlias: '#controllers',
              })
            },
          }),
        ],
      },
    })

    bundler.ui.switchMode('raw')
    await bundler.bundle()

    assert.snapshot(await fs.contents('.adonisjs/server/controllers.ts')).matchInline(`
      "export const controllers = {}
      "
    `)
  })

  test('use custom tsconfig for build', async ({ assert, fs }) => {
    await Promise.all([
      fs.create(
        'config/tsconfig.build.json',
        JSON.stringify({
          compilerOptions: {
            outDir: '../build',
            rootDir: '../',
            skipLibCheck: true,
            target: 'ESNext',
            module: 'NodeNext',
            lib: ['ESNext'],
          },
          include: ['../*.ts'],
        })
      ),
      fs.create('adonisrc.ts', 'export default {}'),
      fs.create('index.ts', 'export default function main() {}'),
      fs.createJson('package.json', { type: 'module' }),
      fs.create('package-lock.json', '{}'),
    ])

    const bundler = new Bundler(fs.baseUrl, ts, {})
    bundler.ui.switchMode('raw')
    await bundler.bundle(true, 'npm', {
      tsconfigPath: './config/tsconfig.build.json',
    })

    await Promise.all([
      assert.fileExists('./build/adonisrc.js'),
      assert.fileExists('./build/index.js'),
      assert.fileExists('./build/package.json'),
      assert.fileExists('./build/package-lock.json'),
    ])
  })

  test('build to a relative output directory containing repeated slashes')
    .with(['.//build', './//build'])
    .run(async ({ assert, fs }, outDir) => {
      await fs.createJson('tsconfig.json', {
        compilerOptions: { outDir, target: 'ESNext', module: 'NodeNext' },
      })
      await fs.create('index.ts', 'export const value = 42')
      await fs.createJson('package.json', { type: 'module' })
      await fs.create('build/stale.txt', 'previous build')

      /**
       * Assert the cleanup target before building so a regression cannot
       * remove an unrelated directory outside this fixture.
       */
      assert.equal(
        readTsConfig(fs.basePath)!.getNormalizedOutDir(),
        string.toUnixSlash(join(fs.basePath, 'build'))
      )

      const bundler = new Bundler(fs.baseUrl, ts, {})
      bundler.ui.switchMode('raw')
      assert.isTrue(await bundler.bundle(true, 'npm'))

      await assert.fileExists('build/index.js')
      await assert.fileExists('build/package.json')
      await assert.fileNotExists('build/stale.txt')
      await assert.fileExists('index.ts')
    })
})
