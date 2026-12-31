/*
 * @adonisjs/assembler
 *
 * (c) AdonisJS
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

import Cache from 'tmp-cache'
import { isJunk } from 'junk'
import fastGlob from 'fast-glob'
import Hooks from '@poppinss/hooks'
import { existsSync } from 'node:fs'
import getRandomPort from 'get-port'
import { execaNode, execa } from 'execa'
import { importDefault } from '@poppinss/utils'
import string from '@poppinss/utils/string'
import { copyFile, mkdir } from 'node:fs/promises'
import { EnvLoader, EnvParser } from '@adonisjs/env'
import chokidar, { type ChokidarOptions } from 'chokidar'
import { parseTsconfig, type TsConfigResult } from 'get-tsconfig'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import debug from './debug.ts'
import { type CodeGen } from './codegen.ts'
import { type DevServer } from './dev_server.ts'
import { type RoutesListItem } from './types/code_scanners.ts'
import type { RunScriptOptions } from './types/common.ts'
import { RoutesScanner } from './code_scanners/routes_scanner/main.ts'
import { type AllHooks, type HookParams, type RouterHooks } from './types/hooks.ts'

/**
 * Default set of args to pass in order to run TypeScript
 * source. Used by "run" and "runNode" scripts
 */
const DEFAULT_NODE_ARGS = ['--import=@poppinss/ts-exec', '--enable-source-maps']

export function readTsConfig(
  cwd: string,
  path: string = 'tsconfig.json'
): (TsConfigResult & { getNormalizedOutDir(): string }) | null {
  const tsConfigPath = join(cwd, path)
  debug('reading config file from location "%s"', tsConfigPath)

  try {
    const tsConfig = parseTsconfig(tsConfigPath)
    if (tsConfig.include) {
      tsConfig.include = tsConfig.include.map((resolvedPath) => {
        return resolvedPath.replace(cwd, '')
      })
    }

    if (tsConfig.exclude) {
      tsConfig.exclude = tsConfig.exclude.map((resolvedPath) => {
        return resolvedPath.replace(cwd, '')
      })
    }

    debug('read tsconfig %O', tsConfig)
    return {
      path: tsConfigPath,
      config: tsConfig,
      /**
       * Resolve the build output directory and reject the application root
       * or any parent directory before it can be cleaned up.
       */
      getNormalizedOutDir() {
        const configuredOutDir = tsConfig.compilerOptions?.outDir ?? null
        const outDir =
          configuredOutDir === null
            ? resolve(cwd, 'build')
            : resolve(dirname(tsConfigPath), configuredOutDir)

        const relativeAppRoot = relative(outDir, cwd)
        if (
          !isAbsolute(relativeAppRoot) &&
          relativeAppRoot !== '..' &&
          !relativeAppRoot.startsWith(`..${sep}`)
        ) {
          throw new Error(
            `Cannot use "${outDir}" as the build output directory. It must not be the application root or one of its parent directories.`
          )
        }

        return string.toUnixSlash(outDir)
      },
    }
  } catch {
    return null
  }
}

/**
 * Runs a Node.js script as a child process and inherits the stdio streams
 *
 * This function spawns a Node.js child process with TypeScript support enabled
 * by default through ts-exec. It's primarily used for running development
 * servers and test scripts.
 *
 * @param cwd - The current working directory URL or string path
 * @param options - Script execution options including args, environment, etc.
 * @returns Child process instance from execa
 */
export function runNode(cwd: string | URL, options: RunScriptOptions) {
  const childProcess = execaNode(options.script, options.scriptArgs, {
    nodeOptions: DEFAULT_NODE_ARGS.concat(options.nodeArgs),
    preferLocal: true,
    windowsHide: false,
    localDir: cwd,
    cwd,
    reject: options.reject ?? false,
    buffer: false,
    stdio: options.stdio || 'inherit',
    env: {
      ...(options.stdio === 'pipe' ? { FORCE_COLOR: 'true' } : {}),
      ...options.env,
    },
  })

  return childProcess
}

/**
 * Runs a script as a child process and inherits the stdio streams
 *
 * This function spawns a generic child process for running any executable
 * script. Unlike runNode, this doesn't include TypeScript-specific Node.js arguments.
 *
 * @param cwd - The current working directory URL or string path
 * @param options - Script execution options (excluding nodeArgs)
 * @returns Child process instance from execa
 */
export function run(cwd: string | URL, options: Omit<RunScriptOptions, 'nodeArgs'>) {
  const childProcess = execa(options.script, options.scriptArgs, {
    preferLocal: true,
    windowsHide: false,
    localDir: cwd,
    cwd,
    reject: options.reject ?? true,
    buffer: false,
    stdio: options.stdio || 'inherit',
    env: {
      ...(options.stdio === 'pipe' ? { FORCE_COLOR: 'true' } : {}),
      ...options.env,
    },
  })

  return childProcess
}

/**
 * Watches the file system using chokidar with the provided options
 *
 * Creates a file system watcher that monitors the current directory
 * for changes, supporting various chokidar options for customization.
 *
 * @param options - Chokidar watch options
 * @returns Chokidar FSWatcher instance
 */
export function watch(options: ChokidarOptions) {
  return chokidar.watch(['.'], options)
}

/**
 * Returns the port to use after inspecting the dot-env files inside
 * a given directory.
 *
 * A random port is used when the specified port is in use on the
 * host where the app will listen. The "PORT" and the "HOST" values are
 * read the way the app reads them:
 *
 * - The "process.env" value is used if exists.
 * - Otherwise, the dot-env files are loaded using the "EnvLoader" and
 *   the value of the first file (in the order of priority) that
 *   defines it is used.
 * - Falls back to port 3333 if no PORT is found.
 * - The port is checked on all the local hosts if no HOST is found.
 *
 * @param cwd - The current working directory URL
 * @returns Promise resolving to an available port number
 */
export async function getPort(cwd: URL): Promise<number> {
  const readEnvVariable = await createEnvReader(cwd)
  const port = readEnvVariable('PORT')
  const host = readEnvVariable('HOST')

  return getRandomPort({
    port: port ? Number(port) : 3333,
    ...(host ? { host } : {}),
  })
}

/**
 * Returns the port to use for the Vite HMR websocket server.
 *
 * A random port is used when the specified port is in use. The
 * "VITE_HMR_PORT" value is read the way the app reads it:
 *
 * - The "process.env" value is used if exists.
 * - Otherwise, the dot-env files are loaded using the "EnvLoader" and
 *   the value of the first file (in the order of priority) that
 *   defines it is used.
 * - Falls back to port 24678 if no VITE_HMR_PORT is found.
 *
 * @param cwd - The current working directory URL
 * @returns Promise resolving to an available port number
 */
export async function getHmrPort(cwd: URL): Promise<number> {
  const readEnvVariable = await createEnvReader(cwd)
  const port = readEnvVariable('VITE_HMR_PORT')

  return getRandomPort({ port: port ? Number(port) : 24678 })
}

/**
 * Loads the dot-env files and returns a function to read an environment
 * variable from "process.env", or from the first dot-env file (in the
 * order of priority) that defines it
 */
async function createEnvReader(cwd: URL): Promise<(key: string) => string | undefined> {
  const files = await new EnvLoader(cwd).load()
  const filesValues = await Promise.all(
    files.map((file) => new EnvParser(file.contents, cwd).parse())
  )

  return (key) => process.env[key] || filesValues.find((values) => values[key])?.[key]
}

/**
 * Helper function to copy files from relative paths or glob patterns
 *
 * This function handles copying files and directories while preserving
 * directory structure. It supports both direct file paths and glob patterns,
 * and automatically filters out junk files.
 *
 * @param files - Array of file paths or glob patterns to copy
 * @param cwd - Source directory path
 * @param outDir - Destination directory path
 * @returns Promise resolving when all files are copied
 */
export async function copyFiles(files: string[], cwd: string, outDir: string) {
  /**
   * Looping over files and create a new collection with paths
   * and glob patterns
   */
  const { paths, patterns } = files.reduce<{ patterns: string[]; paths: string[] }>(
    (result, file) => {
      /**
       * If file is a glob pattern, then push it to patterns
       */
      if (fastGlob.isDynamicPattern(file)) {
        result.patterns.push(file)
        return result
      }

      /**
       * Otherwise, check if file exists and push it to paths to copy
       */
      if (existsSync(join(cwd, file))) {
        result.paths.push(file)
      }

      return result
    },
    { patterns: [], paths: [] }
  )

  debug('copyFiles inputs: %O, paths: %O, patterns: %O', files, paths, patterns)

  /**
   * Getting list of relative paths from glob patterns
   */
  const filePaths = paths.concat(await fastGlob(patterns, { cwd, dot: true })).filter((file) => {
    return !isJunk(basename(file))
  })

  /**
   * Computing the source and the destination of each file by keeping
   * the same directory structure
   */
  const copies = filePaths.map((file) => {
    const src = isAbsolute(file) ? file : join(cwd, file)
    return { src, dest: join(outDir, relative(cwd, src)) }
  })

  /**
   * Creating each unique destination directory one after the other,
   * before copying any file. Concurrent "mkdir" calls for the same
   * nested path fail with "ENOTDIR" on virtualized filesystems, like
   * the mounts of Docker Desktop.
   */
  const directories = new Set(copies.map(({ dest }) => dirname(dest)))
  debug('creating directories %O', directories)
  for (const directory of directories) {
    await mkdir(directory, { recursive: true })
  }

  /**
   * Finally copy files to the destination in parallel
   */
  debug('copying files %O to destination "%s"', filePaths, outDir)
  return await Promise.all(copies.map(({ src, dest }) => copyFile(src, dest)))
}

/**
 * Memoize a function using an LRU cache. The function must accept
 * only one argument as a string value.
 *
 * This utility provides caching for expensive function calls to improve
 * performance by storing results in memory.
 *
 * @param fn - Function to memoize (only first argument is considered for memoization)
 * @param maxKeys - Optional maximum number of cached keys
 * @returns Memoized version of the function
 */
export function memoize<T extends any[], Result>(
  fn: (input: string, ...args: T) => any,
  maxKeys?: number
): (input: string, ...args: T) => Result {
  const cache = new Cache<string, Result>({ max: maxKeys })

  return (input: string, ...args: T) => {
    if (cache.has(input)) {
      return cache.get(input)!
    }
    return fn(input, ...args)
  }
}

/**
 * Returns a boolean telling if the path value is a relative
 * path starting with "./" or "../"
 *
 * @param pathValue - The path string to check
 * @returns True if the path is relative, false otherwise
 */
export function isRelative(pathValue: string) {
  return pathValue.startsWith('./') || pathValue.startsWith('../')
}

/**
 * Imports a selected set of lazy hooks and creates an instance of the
 * Hooks class
 *
 * This function dynamically imports and initializes hooks based on the
 * provided configuration, supporting different types of hooks for various
 * assembler operations.
 *
 * @param rcFileHooks - Hook configuration from the RC file
 * @param names - Array of hook names to load
 * @returns Promise resolving to configured Hooks instance
 */
export async function loadHooks<K extends keyof AllHooks>(
  rcFileHooks: Partial<AllHooks> | undefined,
  names: K[]
): Promise<
  Hooks<{
    [P in K]: [HookParams<P>, HookParams<P>]
  }>
> {
  const groups = names.map((name) => {
    return {
      group: name,
      hooks: rcFileHooks?.[name] ?? [],
    }
  })

  const hooks = new Hooks<{
    [P in K]: [HookParams<P>, HookParams<P>]
  }>()

  for (const { group, hooks: collection } of groups) {
    for (const item of collection) {
      if ('run' in item) {
        hooks.add(group, item.run as any)
      } else {
        hooks.add(group, await importDefault<{}>(item))
      }
    }
  }

  return hooks
}

/**
 * Returns a boolean telling if any hook is listening for routes related
 * events.
 *
 * Use it to skip the work of collecting the routes in the first place, since
 * nothing consumes them when no hook has been registered.
 *
 * @param hooks - The hooks instance to inspect
 * @returns True when atleast one routes hook has been registered
 */
export function hasRoutesHooks<
  RouteHooks extends {
    [P in keyof RouterHooks]: [HookParams<P>, HookParams<P>]
  },
>(hooks: Hooks<RouteHooks>): boolean {
  return hooks.has('routesCommitted') || hooks.has('routesScanning') || hooks.has('routesScanned')
}

/**
 * Shares the routes with the hooks that are listening for them and scans them
 * when some hook has shown an interest in the scanned output.
 *
 * The routes codegen is performed by the dev-server as well as the codegen, so
 * the sequence lives here to keep both of them in sync. The callers own their
 * own edges. For example, where the routes come from and what happens when the
 * processing fails.
 *
 * @param hooks - The hooks instance to run the hooks from
 * @param parent - The instance shared with the hooks as their parent
 * @param cwdPath - The project root, used by the routes scanner to resolve paths
 * @param routes - Routes grouped by their domain
 * @returns The routes scanner, when the routes were scanned
 *
 * @example
 * const scanner = await processRoutes(hooks, devServer, cwdPath, routesList)
 */
export async function processRoutes<
  RouteHooks extends {
    [P in keyof RouterHooks]: [HookParams<P>, HookParams<P>]
  },
>(
  hooks: Hooks<RouteHooks>,
  parent: DevServer | CodeGen,
  cwdPath: string,
  routes: Record<string, RoutesListItem[]>
): Promise<RoutesScanner | undefined> {
  const scanRoutes = hooks.has('routesScanning') || hooks.has('routesScanned')
  const shareRoutes = hooks.has('routesCommitted')

  /**
   * Return early when there are no hooks listening for routes
   * related events
   */
  if (!scanRoutes && !shareRoutes) {
    debug('no hooks are listening for routes. skipping routes codegen')
    return
  }

  /**
   * Notify about the existence of routes
   */
  if (shareRoutes) {
    await hooks.runner('routesCommitted').run(parent, routes)
  }

  /**
   * Scan routes and notify scanning and scanned hooks
   */
  if (scanRoutes) {
    const routesScanner = new RoutesScanner(cwdPath, [])
    await hooks.runner('routesScanning').run(parent, routesScanner)

    for (const domain of Object.keys(routes)) {
      await routesScanner.scan(routes[domain])
    }

    await hooks.runner('routesScanned').run(parent, routesScanner)
    return routesScanner
  }
}

/**
 * Wraps a function inside another function that throttles the concurrent
 * executions of a function. If the function is called too quickly, then
 * it may result in two invocations at max.
 *
 * This utility prevents overwhelming the system with rapid successive calls
 * by ensuring only one execution happens at a time, with at most one queued call.
 *
 * @param fn - Function to throttle
 * @param name - Optional name for debugging purposes
 * @returns Throttled version of the function
 */
export function throttle<Args extends any[]>(
  fn: (...args: Args) => PromiseLike<any>,
  name?: string
): (...args: Args) => Promise<void> {
  name = name || 'throttled'

  let isBusy = false
  let hasQueuedCalls = false
  let lastCallArgs: Args

  async function throttled(...args: Args) {
    if (isBusy) {
      debug('ignoring "%s" invocation as current execution is in progress', name)
      hasQueuedCalls = true
      lastCallArgs = args
      return
    }

    isBusy = true
    debug('executing throttled function "%s"', name)
    try {
      await fn(...args)
      debug('executed throttled function "%s"', name)
    } finally {
      isBusy = false
      if (hasQueuedCalls) {
        hasQueuedCalls = false
        debug('resuming and running latest "%s" invocation', name)
        await throttled(...lastCallArgs)
      }
    }
  }

  return throttled
}

/**
 * Removes the file extension from a file path
 *
 * @param filePath - The file path with extension
 * @returns The file path without extension
 */
export function removeExtension(filePath: string) {
  return filePath.substring(0, filePath.lastIndexOf('.'))
}
