import assert from 'node:assert/strict'
import { Bundler } from '@adonisjs/assembler'
import config from './adonisrc.js'

const bundler = new Bundler(new URL('./', import.meta.url), { hooks: config.hooks })
assert.ok(await bundler.bundle(true, 'npm', { compiler: 'tsrs' }))
