/*
 * @adonisjs/assembler
 *
 * (c) AdonisJS
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

import { join } from 'node:path'
import { test } from '@japa/runner'
import { ValidatorScanner } from '../../src/code_scanners/validator_scanner/main.ts'

function scanStore(appRoot: string) {
  return new ValidatorScanner(appRoot).scanHttp({
    path: join(appRoot, 'app/controllers/users_controller.ts'),
    specifier: '#controllers/users_controller',
    method: 'store',
  })
}

function scanPost(appRoot: string) {
  return new ValidatorScanner(appRoot).scanSocket({
    path: join(appRoot, 'chat.ts'),
    specifier: '#chat',
    method: 'post',
  })
}

test.group('Validator scanner', () => {
  test('keep HTTP unions but withhold ambiguous socket validators on the same scanner', async ({
    assert,
    fs,
  }) => {
    await fs.create(
      'chat.ts',
      `
      import { create, edit } from '#validators/chat'
      export default class Chat {
        post({ request, message }) {
          request.validateUsing(create)
          request.validateUsing(edit)
          message.validateUsing(edit)
          message.validateUsing(create)
        }
        read({ request }) { request.validateUsing(create) }
      }
    `
    )
    const scanner = new ValidatorScanner(fs.basePath)
    const target = { path: join(fs.basePath, 'chat.ts'), specifier: '#chat', method: 'post' }
    const [http, socket] = await Promise.all([scanner.scanHttp(target), scanner.scanSocket(target)])
    assert.deepEqual(
      http.validators.map(({ name }) => name),
      ['create', 'edit']
    )
    assert.deepEqual(http.diagnostics, [])
    assert.deepEqual(socket, { diagnostics: [{ reason: 'multiple', expression: 'create' }] })
    assert.deepEqual(await scanner.scanSocket({ ...target, method: 'read' }), { diagnostics: [] })
  })

  test('refresh a changed handler and its imports after invalidation', async ({ assert, fs }) => {
    const scanner = new ValidatorScanner(fs.basePath)
    const target = { path: join(fs.basePath, 'chat.ts'), specifier: '#chat', method: 'post' }
    const write = (name: string) =>
      fs.create(
        'chat.ts',
        `
      import { ${name} as v } from '#validators/chat'
      export default class Chat { post(ctx) { ctx.message.validateUsing(v) } }
    `
      )
    await write('before')
    const first = await scanner.scanSocket(target)
    assert.equal(first.validator?.import.value, 'before')
    first.validator!.import.value = 'changed by caller'
    const repeated = await scanner.scanSocket(target)
    assert.equal(repeated.validator?.import.value, 'before')
    await write('after')
    scanner.invalidate(target.path)
    const second = await scanner.scanSocket(target)
    assert.equal(second.validator?.import.value, 'after')
  })

  test('discard a pending scan on {scope} invalidation')
    .with([{ scope: 'file' }, { scope: 'global' }])
    .run(async ({ assert, fs }, { scope }) => {
      const scanner = new ValidatorScanner(fs.basePath)
      const target = { path: join(fs.basePath, 'chat.ts'), specifier: '#chat', method: 'post' }
      const write = (name: string) =>
        fs.create(
          'chat.ts',
          `import ${name} from '#v'; export default class Chat { post({message}) { message.validateUsing(${name}) } }`
        )
      await write('before')
      const pending = scanner.scanSocket(target)
      scanner.invalidate(scope === 'file' ? target.path : undefined)
      const first = await pending
      assert.equal(first.validator?.name, 'before')
      await write('after')
      const second = await scanner.scanSocket(target)
      assert.equal(second.validator?.name, 'after')
    })

  test('scan the default instance handler: {source}')
    .with(
      [
        'export default class Chat { HANDLER }',
        'export default class { HANDLER }',
        'class Chat { HANDLER } export default Chat',
        'export class Chat { HANDLER } export { Chat as default }',
        'export default class Chat { static post({message}) { message.validateUsing(other) } HANDLER }',
      ].map((source) => ({ source }))
    )
    .run(async ({ assert, fs }, { source }) => {
      await fs.create(
        'chat.ts',
        `
        import { send, other } from '#validators/chat'
        class Helper { post({message}) { message.validateUsing(other) } }
        ${source.replace('HANDLER', 'post({message}) { message.validateUsing(send) }')}
      `
      )
      const result = await scanPost(fs.basePath)
      assert.deepEqual(result, {
        validator: {
          name: 'send',
          import: { type: 'named', value: 'send', specifier: '#validators/chat' },
        },
        diagnostics: [],
      })
    })

  test('never infer from an unrelated class when the default export is not a local class')
    .with([
      'export default {}',
      "export { Helper as default } from './other.js'",
      'export default wrap(Helper)',
    ])
    .run(async ({ assert, fs }, statement) => {
      await fs.create(
        'chat.ts',
        `import v from '#v'; class Helper { post(ctx) { ctx.message.validateUsing(v) } } ${statement}`
      )
      assert.deepEqual(await scanPost(fs.basePath), {
        diagnostics: [{ reason: 'unresolved', expression: 'post' }],
      })
    })

  test('reject accessors as handlers')
    .with(['get post() { return 1 }', 'set post(ctx) { ctx.message.validateUsing(v) }'])
    .run(async ({ assert, fs }, member) => {
      await fs.create('chat.ts', `import v from '#v'; export default class Chat { ${member} }`)
      const result = await scanPost(fs.basePath)
      assert.deepEqual(result.diagnostics, [{ reason: 'unresolved', expression: 'post' }])
    })

  test('detect a second export via {receiver} in post({param}) {alias}')
    .with([
      { param: '{ message }', alias: 'const m = (message)', receiver: 'm', direct: 'message' },
      { param: '{ message: msg }', alias: 'const m = msg', receiver: 'm', direct: 'msg' },
      { param: '{ message, message: m }', alias: '', receiver: 'm', direct: 'message' },
      { param: 'ctx', alias: `const { 'message': m } = ctx`, receiver: 'm', direct: 'ctx.message' },
      {
        param: 'ctx',
        alias: `const { ['message']: m } = ctx`,
        receiver: 'm',
        direct: 'ctx.message',
      },
      {
        param: 'ctx',
        alias: 'const { message, message: m } = ctx',
        receiver: 'm',
        direct: 'message',
      },
      { param: 'ctx', alias: 'const c = ctx', receiver: 'c?.message', direct: 'ctx.message' },
      {
        param: 'ctx',
        alias: 'const c = ctx; const m = c.message',
        receiver: 'm',
        direct: 'ctx.message',
      },
      {
        param: 'ctx',
        alias: 'const c = ctx; const { message: m } = c',
        receiver: 'm',
        direct: 'ctx.message',
      },
      { param: 'ctx', alias: 'const c = ctx', receiver: `c?.['message']`, direct: 'ctx.message' },
    ])
    .run(async ({ assert, fs }, { param, alias, receiver, direct }) => {
      await fs.create(
        'chat.ts',
        `
        import { send, edit } from '#validators/chat'
        export default class Chat {
          post(${param}) {
            ${alias}
            if (flag) return ${receiver}.validateUsing(send)
            return ${direct}.validateUsing(edit)
          }
        }
      `
      )
      assert.deepEqual(await scanPost(fs.basePath), {
        diagnostics: [{ reason: 'multiple', expression: 'edit' }],
      })
    })

  test('track the original message binding up to its first write', async ({ assert, fs }) => {
    await fs.create(
      'chat.ts',
      `
      import v from '#v'
      export default class Chat {
        post(ctx) {
          items.map(ctx => { ctx = other })
          ctx.message['validateUsing'](v)
          ctx = other
        }
        edit(ctx) { ctx = other; ctx.message.validateUsing(v) }
        read({message: msg}) { msg = other; msg.validateUsing(v) }
        replace(ctx) { (ctx) = other; ctx.message.validateUsing(v) }
        rename({message, message: msg}) {
          msg = other
          message.validateUsing(v)
          msg.validateUsing(v)
        }
      }
    `
    )
    const scanner = new ValidatorScanner(fs.basePath)
    const scan = (method: string) =>
      scanner.scanSocket({ path: join(fs.basePath, 'chat.ts'), specifier: '#chat', method })
    assert.deepEqual(await Promise.all(['post', 'edit', 'read', 'replace', 'rename'].map(scan)), [
      {
        validator: { name: 'v', import: { type: 'default', value: 'v', specifier: '#v' } },
        diagnostics: [],
      },
      { diagnostics: [{ reason: 'unresolved', expression: 'ctx' }] },
      { diagnostics: [{ reason: 'unresolved', expression: 'msg' }] },
      { diagnostics: [{ reason: 'unresolved', expression: 'ctx' }] },
      { diagnostics: [{ reason: 'unresolved', expression: 'msg' }] },
    ])
  })

  test('distinguish a captured message from a context alias after {write}')
    .with([
      { write: 'ctx.message = other' },
      { write: 'alias.message = other' },
      { write: '({ message: ctx.message } = other)' },
      { write: '({ message: (ctx.message) } = other)' },
      { write: '[(alias.message)] = items' },
      { write: '[{ value: alias.message = fallback }] = items' },
    ])
    .run(async ({ assert, fs }, { write }) => {
      await fs.create(
        'chat.ts',
        `
        import v from '#v'
        export default class Chat {
          post(ctx) {
            const alias = ctx
            const captured = alias.message;
            ${write}
            captured.validateUsing(v)
            alias.message.validateUsing(v)
            ctx.message.validateUsing(v)
          }
        }
      `
      )
      assert.deepEqual(await scanPost(fs.basePath), {
        diagnostics: [
          { reason: 'unresolved', expression: 'alias' },
          { reason: 'unresolved', expression: 'ctx' },
        ],
      })
    })

  test('withhold a socket validator when a mutable message alias is used', async ({
    assert,
    fs,
  }) => {
    await fs.create(
      'chat.ts',
      `
      import { send, edit } from '#validators/chat'
      export default class Chat {
        post(ctx) {
          let m = ctx.message
          if (flag) m = other
          m.validateUsing(send)
          ctx.message.validateUsing(edit)
        }
      }
    `
    )
    assert.deepEqual(await scanPost(fs.basePath), {
      diagnostics: [{ reason: 'unresolved', expression: 'm' }],
    })
  })

  test('resolve local message aliases only within their context and block', async ({
    assert,
    fs,
  }) => {
    await fs.create(
      'chat.ts',
      `
      import { send, edit, unrelated } from '#validators/chat'
      export default class Chat {
        post(ctx) {
          items.map(ctx => { const { message: msg } = ctx; msg.validateUsing(unrelated) })
          if (flag) {
            const { message: msg } = (ctx)
            items.map(msg => msg.validateUsing(unrelated))
            return msg?.validateUsing(send)
          }
          const msg = other
          msg.validateUsing(unrelated)
          return ctx.message.validateUsing(edit)
        }
      }
    `
    )
    const result = await scanPost(fs.basePath)
    assert.deepEqual(result.diagnostics, [
      { reason: 'shadowed', expression: 'msg' },
      { reason: 'multiple', expression: 'edit' },
    ])
    assert.isUndefined(result.validator)
  })

  test('distinguish local bindings from imports: {body}')
    .with(
      [
        'function v() {} CALL',
        'function* v() {} CALL',
        'class v {} CALL',
        'abstract class v {} CALL',
        'enum v { A } CALL',
        'using v = get(); CALL',
        'await using v = get(); CALL',
        'using first = get(), v = get(); CALL',
        'const fn = function v() { CALL }',
        'const fn = function* v() { CALL }',
        'const C = class v { run() { CALL } }',
        'for (const v of list) { CALL }',
        'for (var v of list) {} CALL',
        'try {} catch (v) { CALL }',
        'switch (flag) { case 1: const v = local; case 2: CALL }',
        'items.map(({key: [v = fallback]}) => { CALL })',
      ].map((body) => ({ body }))
    )
    .run(async ({ assert, fs }, { body }) => {
      await fs.create(
        'chat.ts',
        `
        import { v, valid } from '#validators/chat'
        export default class Chat { async post({message}) {
          ${body.replace('CALL', 'message.validateUsing(v)')}
          message.validateUsing(valid)
        } }
      `
      )
      const result = await scanPost(fs.basePath)
      assert.deepEqual(result, {
        diagnostics: [{ reason: 'shadowed', expression: 'v' }],
      })
    })

  test('keep socket bindings local to their scope and deduplicate exported paths', async ({
    assert,
    fs,
  }) => {
    await fs.create(
      'chat.ts',
      `
      import { post } from '#validators/chat'
      import * as all from '#validators/chat'
      import { 'p\\u006fst' as escaped } from '#validators/ch\\x61t'
      export default class Chat {
        post({message: msg = fallback}) {
          class Local { static { var post = local } }
          msg.validateUsing(post)
          msg.validateUsing(all.post)
          msg.validateUsing(escaped)
        }
        edit({message = fallback}) { message.validateUsing(post) }
        typed(this: Chat, ctx: SocketContext) {
          { using post = get() }
          ctx.message.validateUsing(post)
        }
      }
    `
    )
    const scanner = new ValidatorScanner(fs.basePath)
    for (const method of ['post', 'edit', 'typed']) {
      const result = await scanner.scanSocket({
        path: join(fs.basePath, 'chat.ts'),
        specifier: '#chat',
        method,
      })
      assert.deepEqual(result, {
        validator: {
          name: 'post',
          import: { type: 'named', value: 'post', specifier: '#validators/chat' },
        },
        diagnostics: [],
      })
    }
  })

  test('reject non-value imports, bare namespaces and inaccessible socket fields', async ({
    assert,
    fs,
  }) => {
    await fs.create(
      'chat.ts',
      `
      import type { A } from '#types'
      import { type B, send } from '#validators/chat'
      import * as all from '#validators/chat'
      export default class Chat {
        static #hidden = schema
        protected static internal = schema
        instance = schema
        post(ctx) {
          ctx.message.validateUsing(Chat.#hidden)
          ctx.message.validateUsing(A)
          ctx.message.validateUsing(B)
          ctx.message.validateUsing(all)
          ctx.message.validateUsing(Chat.internal)
          ctx.message.validateUsing(Chat.instance)
          ctx.message.validateUsing(send)
        }
      }
    `
    )
    const result = await scanPost(fs.basePath)
    assert.deepEqual(result, {
      diagnostics: ['Chat.#hidden', 'A', 'B', 'all', 'Chat.internal', 'Chat.instance'].map(
        (expression) => ({
          reason: 'unresolved',
          expression,
        })
      ),
    })
  })

  test('resolve the request alias without picking up shadowed bindings or nested arguments', async ({
    assert,
    fs,
  }) => {
    await fs.create(
      'users.ts',
      `
      import { create as save, other, factory } from '#validators/user'
      export default class Users {
        async store({ request: req }) {
          items.map(req => req.validateUsing(other))
          { const other = local; req.validateUsing(other) }
          await (req)?.tryValidateUsing?.((save))
          await req.validateUsing(factory(other))
        }
      }
    `
    )
    const scanner = new ValidatorScanner(fs.basePath)
    const result = await scanner.scanHttp({
      path: join(fs.basePath, 'users.ts'),
      method: 'store',
      specifier: '#controllers/users',
    })
    assert.deepEqual(result.validators, [
      { name: 'save', import: { type: 'named', value: 'create', specifier: '#validators/user' } },
    ])
  })

  test('do not infer a re-exported Vine client when a spread may replace its schema', async ({
    assert,
    fs,
  }) => {
    await fs.create(
      'app/controllers/users_controller.ts',
      `
      import vine from '#start/vine'
      import { create } from '#validators/users'
      export default class Users {
        store({ request }) {
          vine.validate({ schema: create, ...options })
          vine.validate({ ...options, schema: create })
        }
      }
    `
    )
    const result = await scanStore(fs.basePath)
    assert.deepEqual(
      result.validators.map(({ name }) => name),
      ['create']
    )
    assert.deepEqual(result.diagnostics, [
      { reason: 'unresolved', expression: '{ schema: create, ...options }' },
    ])
  })

  test('scan only validations on the socket message bound by the handler', async ({
    assert,
    fs,
  }) => {
    await fs.create(
      'app/chat.ts',
      `
      import { post as send, post, other } from '../validators/chat.js'
      export default class Chat {
        static schema = compile()
        private static hidden = compile()
        post({ message: msg }) {
          message.validateUsing(other)
          stranger.message.validateUsing(other)
          other.validate(data)
          request.validateUsing(other)
          ;(msg)?.validateUsing?.((send))
          msg.validateUsing(post)
        }
        edit(context) {
          ;((context)?.message)?.validateUsing((Chat).schema)
        }
        hidden(context) {
          items.map(context => context.message.validateUsing(other))
          context.message.validateUsing(Chat.hidden)
        }
        bad({ message }) {
          { const { send } = local; message.validateUsing(send) }
          items.map(() => {
            if (flag) { var other = local }
            message.validateUsing(other)
          })
          message.validateUsing(factory(other))
          message.validateUsing(unknown)
          message.validateUsing(send)
          message.validateUsing(other)
        }
      }
    `
    )
    const scanner = new ValidatorScanner(fs.basePath)
    const scan = (method: string) =>
      scanner.scanSocket({
        path: join(fs.basePath, 'app/chat.ts'),
        specifier: '#handlers/chat',
        method,
      })
    const send = {
      name: 'send',
      import: { type: 'named', value: 'post', specifier: 'validators/chat.js' },
    }
    assert.deepEqual(await scan('post'), { validator: send, diagnostics: [] })
    assert.deepEqual(await scan('edit'), {
      validator: {
        name: 'Chat.schema',
        import: { type: 'default', value: 'Chat', specifier: '#handlers/chat' },
      },
      diagnostics: [],
    })
    assert.deepEqual(await scan('hidden'), {
      diagnostics: [
        { reason: 'shadowed', expression: 'context' },
        { reason: 'unresolved', expression: 'Chat.hidden' },
      ],
    })
    const bad = await scan('bad')
    assert.deepEqual(bad.diagnostics, [
      { reason: 'shadowed', expression: 'send' },
      { reason: 'shadowed', expression: 'other' },
      { reason: 'unresolved', expression: 'factory(other)' },
      { reason: 'unresolved', expression: 'unknown' },
      { reason: 'multiple', expression: 'other' },
    ])
  })

  test('extract validator for a given method inside a class', async ({ assert, fs }) => {
    await fs.create(
      'app/controllers/users_controller.ts',
      `
      import { createUserValidator, updateUserValidator, deleteUserValidator } from '#validators/user'

      export default class UsersController {
        async store({ request }: HttpContext) {
          await request.validateUsing(createUserValidator)
        }

        async update({ request }: HttpContext) {
          await request.validateUsing(updateUserValidator)
        }

        async destroy({ request }: HttpContext) {
          await request.validateUsing(deleteUserValidator)
        }
      }
    `
    )

    const result = await scanStore(fs.basePath)
    assert.deepEqual(result.validators, [
      {
        import: {
          specifier: '#validators/user',
          type: 'named',
          value: 'createUserValidator',
        },
        name: 'createUserValidator',
      },
    ])
  })

  test('pick correct method when there are many similar methods', async ({ assert, fs }) => {
    await fs.create(
      'app/controllers/users_controller.ts',
      `
      import { createUserValidator } from '#validators/user'

      export default class UsersController {
        async storePhotos({ request }: HttpContext) {
          await request.validateUsing(createUserValidator)
        }

        async photosstore({ request }: HttpContext) {
          await request.validateUsing(nonExistingValidator)
        }

        async storev1({ request }: HttpContext) {
          await request.validateUsing(nonExistingValidator)
        }

        async stor({ request }: HttpContext) {
          await request.validateUsing(nonExistingValidator)
        }

        async store({ request }: HttpContext) {
          await request.validateUsing(createUserValidator)
        }
      }
    `
    )

    const result = await scanStore(fs.basePath)
    assert.deepEqual(result.validators, [
      {
        import: {
          specifier: '#validators/user',
          type: 'named',
          value: 'createUserValidator',
        },
        name: 'createUserValidator',
      },
    ])
  })

  test('extract validator from a namespaced import', async ({ assert, fs }) => {
    await fs.create(
      'app/controllers/users_controller.ts',
      `
      import * as userValidators from '#validators/user'

      export default class UsersController {
        async store({ request }: HttpContext) {
          await request.validateUsing(userValidators.createUserValidator)
        }
      }
    `
    )

    const result = await scanStore(fs.basePath)
    assert.deepEqual(result.validators, [
      {
        import: {
          specifier: '#validators/user',
          type: 'namespace',
          value: 'userValidators',
        },
        name: 'userValidators.createUserValidator',
      },
    ])
  })

  test('extract validator from a default import', async ({ assert, fs }) => {
    await fs.create(
      'app/controllers/users_controller.ts',
      `
      import createUserValidator from '#validators/create_user_validator'

      export default class UsersController {
        async store({ request }: HttpContext) {
          await request.validateUsing(createUserValidator)
        }
      }
    `
    )

    const result = await scanStore(fs.basePath)
    assert.deepEqual(result.validators, [
      {
        import: {
          specifier: '#validators/create_user_validator',
          type: 'default',
          value: 'createUserValidator',
        },
        name: 'createUserValidator',
      },
    ])
  })

  test('return an empty result when there is no validator usage', async ({ assert, fs }) => {
    await fs.create(
      'app/controllers/users_controller.ts',
      `
      export default class UsersController {
        async store({ request }: HttpContext) {
        }
      }
    `
    )

    const result = await scanStore(fs.basePath)
    assert.deepEqual(result, { validators: [], diagnostics: [] })
  })

  test('report a missing controller method', async ({ assert, fs }) => {
    await fs.create(
      'app/controllers/users_controller.ts',
      `
      export default class UsersController {
      }
    `
    )

    const result = await scanStore(fs.basePath)
    assert.deepEqual(result, {
      validators: [],
      diagnostics: [{ reason: 'unresolved', expression: 'store' }],
    })
  })

  test('extract validator from direct usage', async ({ assert, fs }) => {
    await fs.create(
      'app/controllers/users_controller.ts',
      `
      import { createUserValidator } from '#validators/user'

      export default class UsersController {
        async store({ request }: HttpContext) {
          await createUserValidator.validate(request.all())
        }
      }
    `
    )

    const result = await scanStore(fs.basePath)
    assert.deepEqual(result.validators, [
      {
        import: {
          specifier: '#validators/user',
          type: 'named',
          value: 'createUserValidator',
        },
        name: 'createUserValidator',
      },
    ])
  })

  test('extract multiple validators usage', async ({ assert, fs }) => {
    await fs.create(
      'app/controllers/users_controller.ts',
      `
      import { createAdminValidator, createUserValidator } from '#validators/user'

      export default class UsersController {
        async store({ request }: HttpContext) {
          if (request.url() === '/admin') {
            await request.validateUsing(createAdminValidator)
          }
          else {
            await createUserValidator.validate(request.all())
          }
        }
      }
    `
    )

    const result = await scanStore(fs.basePath)
    assert.deepEqual(result.validators, [
      {
        import: {
          specifier: '#validators/user',
          type: 'named',
          value: 'createAdminValidator',
        },
        name: 'createAdminValidator',
      },
      {
        import: {
          specifier: '#validators/user',
          type: 'named',
          value: 'createUserValidator',
        },
        name: 'createUserValidator',
      },
    ])
  })

  test('extract static validator reference from the class', async ({ assert, fs }) => {
    await fs.create(
      'app/controllers/users_controller.ts',
      `
      export default class UsersController {
        static validator = vine.compile(
          vine.object({
            fullName: vine.string(),
            email: vine.string(),
            password: vine.string(),
          })
        )

        async store({ request }: HttpContext) {
          await request.validateUsing(UsersController.validator)
        }
      }
    `
    )

    const result = await scanStore(fs.basePath)
    assert.deepEqual(result.validators, [
      {
        import: {
          specifier: '#controllers/users_controller',
          type: 'default',
          value: 'UsersController',
        },
        name: 'UsersController.validator',
      },
    ])
  })

  test('resolve correct for validator imported using relative path', async ({ assert, fs }) => {
    await fs.create(
      'app/controllers/users_controller.ts',
      `
      import * as userValidators from '../validators/user.ts'

      export default class UsersController {
        async store({ request }: HttpContext) {
          await request.validateUsing(userValidators.createUserValidator)
        }
      }
    `
    )

    const result = await scanStore(fs.basePath)
    assert.deepEqual(result.validators, [
      {
        import: {
          specifier: 'app/validators/user.ts',
          type: 'namespace',
          value: 'userValidators',
        },
        name: 'userValidators.createUserValidator',
      },
    ])
  })

  test('extract validator when using ctx.request.validateUsing', async ({ assert, fs }) => {
    await fs.create(
      'app/controllers/users_controller.ts',
      `
      import { createUserValidator } from '#validators/user'

      export default class UsersController {
        async store(ctx: HttpContext) {
          await ctx.request.validateUsing(createUserValidator)
        }
      }
    `
    )

    const result = await scanStore(fs.basePath)
    assert.deepEqual(result.validators, [
      {
        import: {
          specifier: '#validators/user',
          type: 'named',
          value: 'createUserValidator',
        },
        name: 'createUserValidator',
      },
    ])
  })

  test('extract validator when using ctx.request.tryValidateUsing', async ({ assert, fs }) => {
    await fs.create(
      'app/controllers/users_controller.ts',
      `
      import { createUserValidator } from '#validators/user'

      export default class UsersController {
        async store(ctx: HttpContext) {
          await ctx.request.tryValidateUsing(createUserValidator)
        }
      }
    `
    )

    const result = await scanStore(fs.basePath)
    assert.deepEqual(result.validators, [
      {
        import: {
          specifier: '#validators/user',
          type: 'named',
          value: 'createUserValidator',
        },
        name: 'createUserValidator',
      },
    ])
  })

  test('extract validator when using request.tryValidateUsing', async ({ assert, fs }) => {
    await fs.create(
      'app/controllers/users_controller.ts',
      `
      import { createUserValidator } from '#validators/user'

      export default class UsersController {
        async store({ request }: HttpContext) {
          await request.tryValidateUsing(createUserValidator)
        }
      }
    `
    )

    const result = await scanStore(fs.basePath)
    assert.deepEqual(result.validators, [
      {
        import: {
          specifier: '#validators/user',
          type: 'named',
          value: 'createUserValidator',
        },
        name: 'createUserValidator',
      },
    ])
  })

  test('do not match method name when it appear in body of another method', async ({
    assert,
    fs,
  }) => {
    await fs.create(
      'app/controllers/auth_controller.ts',
      `
      import { loginValidator, signupValidator } from '#validators/user'

      export default class AuthController {
        async register({ request, auth }: HttpContext) {
          const payload = await request.validateUsing(signupValidator)
          const user = await User.create({ ...payload })

          // This method body contains the word "login" which should NOT
          // cause the extractor to match this method when looking for the "login" method
          await auth.use('web').login(user)

          return { success: true }
        }

        async login({ request, auth }: HttpContext) {
          const payload = await request.validateUsing(loginValidator)
          const user = await User.verifyCredentials(payload.email, payload.password)
          await auth.use('web').login(user)
        }
      }
    `
    )

    // Extract validators for the `login` method
    // Should return loginValidator, not signupValidator
    const scanner = new ValidatorScanner(fs.basePath)
    const result = await scanner.scanHttp({
      path: join(fs.basePath, 'app/controllers/auth_controller.ts'),
      method: 'login',
      specifier: '#controllers/auth_controller',
    })
    assert.deepEqual(result.validators, [
      {
        import: { specifier: '#validators/user', type: 'named', value: 'loginValidator' },
        name: 'loginValidator',
      },
    ])
  })
})
