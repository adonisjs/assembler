/*
 * @adonisjs/assembler
 *
 * (c) AdonisJS
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

import { test } from '@japa/runner'
import { join } from 'node:path/posix'
import string from '@poppinss/utils/string'
import { RoutesScanner } from '../../src/code_scanners/routes_scanner/main.ts'

test.group('Routes scanner', () => {
  test('preserve the HTTP request type for {handler}')
    .with(
      [
        'store(ctx) { const request = ctx.request; return request.validateUsing(v) }',
        'store(ctx) { try { const { request } = ctx; return request.validateUsing(v) } catch {} }',
        'store(ctx) { return run(() => { const { request } = ctx; return request.validateUsing(v) }) }',
        'store(ctx) { var { request } = ctx; return request.tryValidateUsing(v) }',
        'store() { const { request } = this.ctx; return request.validateUsing(v) }',
        'store() { const { request } = HttpContext.getOrFail(); return request.validateUsing(v) }',
        'store({ request }) { return run(() => { const { request } = HttpContext.getOrFail(); return request.validateUsing(v) }) }',
        'store({ request }) { return run(() => { const { request } = this.ctx; return request.validateUsing(v) }) }',
        'store({ request }) { return run(() => { const request = HttpContext.getOrFail().request; return request.validateUsing(v) }) }',
        'store({ request }) { return run(() => { const request = this.ctx.request; return request.validateUsing(v) }) }',
        'store({ request }) { const req = request; return req.tryValidateUsing(v) }',
        'store() { return HttpContext.getOrFail().request.validateUsing(v) }',
        'store({ request = fallback }) { return request.validateUsing(v) }',
        'store({ request }) { return request.validateUsing(v!) }',
        'store({ request }) { return request.validateUsing(<Schema>v) }',
        'store({ request }) { return request.validateUsing(v as Schema) }',
        'store({ request }) { return request.validateUsing(v satisfies Schema) }',
        'store({ request }) { return client.validate({ data: request.all(), schema: v }) }',
        'store({ request }) { return client.tryValidate({ schema, data: request.all() }) }',
        'store({ request }) { return vine.validate({ schema: v, data: request.all() }) }',
        'store({ request }) { return vine.tryValidate({ data: request.all(), schema }) }',
      ]
        .map((handler) => ({ handler, vineImport: `import vine from '#start/vine'` }))
        .concat(
          [
            'store({ request }) { return vine.validate(request.all()) }',
            `store({ request }) { return vine.validate({ schema: request.input('schema') }) }`,
          ].map((handler) => ({
            handler,
            vineImport: `import { create as vine } from '#validators/users'`,
          }))
        )
    )
    .run(async ({ assert, fs }, { handler, vineImport }) => {
      await fs.create(
        'users.ts',
        `
        import client from '@vinejs/vine'
        import { create as v, create as schema } from '#validators/users'
        ${vineImport}
        export default class Users { ${handler} }
      `
      )
      const scanner = new RoutesScanner(fs.basePath, [])
      scanner.pathsResolver.use(() => new URL('users.ts', fs.baseUrl).href)
      await scanner.scan([
        {
          domain: 'root',
          methods: ['POST'],
          pattern: '/users',
          tokens: [],
          handler: { importExpression: `() => import('#controllers/users')`, method: 'store' },
        },
      ])
      assert.equal(
        scanner.getScannedRoutes()[0].request?.type,
        "InferInput<(typeof import('#validators/users').create)>"
      )
    })

  test('infer the request union from context, Vine and direct validation', async ({
    assert,
    fs,
  }) => {
    await fs.create(
      'users.ts',
      `
      import vine from '@vinejs/vine'
      import Base from '#controllers/base'
      import { 'create\\u002duser' as createUser } from "#validators/user's"
      import fallback, { update as edit } from '#validators/user'
      export default class Users extends Base {
        static create = vine.compile(schema)
        protected static preview = vine.compile(previewSchema)
        static get replace() { return vine.compile(replaceSchema) }
        store(ctx) {
          const { request } = ctx
          if (flag) return fallback.validate(request.all())
          if (other) return request.validateUsing(Users.create)
          if (preview) return request.validateUsing(Users.preview)
          if (replace) return request.validateUsing(Users.replace)
          if (inherited) return vine.tryValidate({ schema: Users.inherited, data: request.all() })
          if (create) return request.validateUsing(createUser)
          return vine.validate({ schema: edit, data: request.all() })
        }
      }
    `
    )
    const scanner = new RoutesScanner(fs.basePath, [])
    scanner.pathsResolver.use(() => new URL('users.ts', fs.baseUrl).href)
    await scanner.scan([
      {
        domain: 'root',
        methods: ['POST'],
        pattern: '/users',
        tokens: [],
        handler: { importExpression: `() => import('#controllers/users')`, method: 'store' },
      },
    ])
    assert.equal(
      scanner.getScannedRoutes()[0].request?.type,
      [
        "InferInput<(typeof import('#controllers/users').default)['create']>",
        "InferInput<(typeof import('#controllers/users').default)['preview']>",
        "InferInput<(typeof import('#controllers/users').default)['replace']>",
        "InferInput<(typeof import('#controllers/users').default)['inherited']>",
        `InferInput<(typeof import('#validators/user\\'s')["create-user"])>`,
        "InferInput<(typeof import('#validators/user').update)>",
        "InferInput<(typeof import('#validators/user').default)>",
      ].join('|')
    )
  })

  test('an empty validator override skips inference without emitting an empty type', async ({
    assert,
    fs,
  }) => {
    await fs.create(
      'users.ts',
      `import v from '#v'; export default class Users { store({request}) { request.validateUsing(v) } }`
    )
    const scanner = new RoutesScanner(fs.basePath, [])
    scanner.pathsResolver.use(() => new URL('users.ts', fs.baseUrl).href)
    scanner.extractValidators((route) => (route.pattern === '/skip' ? [] : undefined))
    await scanner.scan(
      ['/skip', '/infer'].map((pattern) => ({
        domain: 'root',
        methods: ['POST'],
        pattern,
        tokens: [],
        handler: { importExpression: `() => import('#controllers/users')`, method: 'store' },
      }))
    )
    assert.deepEqual(
      scanner.getScannedRoutes().map((route) => route.request?.type),
      [undefined, "InferInput<(typeof import('#v').default)>"]
    )
  })

  test('scan routes and infer their request and response types', async ({ assert, fs }) => {
    await fs.createJson('package.json', {
      imports: {
        '#controllers/*': './app/controllers/*.ts',
      },
    })

    await fs.create(
      'app/controllers/users_controller.ts',
      `
      import User from '#models/user'
      import { createUserValidator, updateUserValidator } from '#validators/user'

      export default class UsersController {
        async index({ inertia }: HttpContext) {
          return interia.render('users/list', {
            users: await User.all()
          })
        }

        async create({ inertia }: HttpContext) {
          return interia.render('auth/register')
        }

        async store({ request, response, response }: HttpContext) {
          const payload = await request.validateUsing(
            createUserValidator,
          )

          await User.create(payload)
          response.redirect().back()
        }

        async edit({ auth, inertia }: HttpContext) {
          return interia.render('users/edit', {
            user: auth.getUserOrFail(),
          })
        }

        async update({ request, auth, response, response }: HttpContext) {
          const user = auth.getUserOrFail()
          const payload = await request.validateUsing(
            updateUserValidator,
            {
              meta: { id: user.id }
            }
          )

          user.merge(payload)
          response.redirect().back()
        }
      }
    `
    )

    const source = string.toUnixSlash(fs.basePath)
    const scanner = new RoutesScanner(source, [])
    scanner.pathsResolver.use((specifier) => {
      const [namespace, ...rest] = specifier.split('/')
      const fileName = rest.pop()
      const resolvedPath = namespace === '#controllers' ? './app/controllers' : ''
      return new URL([resolvedPath, ...rest, `${fileName}.ts`].join('/'), fs.baseUrl).href
    })

    await scanner.scan([
      {
        domain: 'root',
        methods: ['GET', 'HEAD'],
        pattern: '/users',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/users_controller')`,
          method: 'index',
        },
      },
      {
        domain: 'root',
        methods: ['GET', 'HEAD'],
        pattern: '/users/create',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/users_controller')`,
          method: 'create',
        },
      },
      {
        domain: 'root',
        methods: ['POST'],
        pattern: '/users',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/users_controller')`,
          method: 'store',
        },
      },
      {
        domain: 'root',
        methods: ['GET', 'HEAD'],
        pattern: '/users/:id/edit',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/users_controller')`,
          method: 'edit',
        },
      },
      {
        domain: 'root',
        methods: ['PUT'],
        pattern: '/users/:id',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/users_controller')`,
          method: 'update',
        },
      },
    ])

    assert.deepEqual(scanner.getControllers(), [
      join(source, 'app/controllers/users_controller.ts'),
    ])
    assert.snapshot(scanner.getScannedRoutes()).matchInline(`
      [
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "index",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "GET",
            "HEAD",
          ],
          "name": "users.index",
          "pattern": "/users",
          "request": undefined,
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['index']>",
          },
          "tokens": [],
          "validators": undefined,
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "create",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "GET",
            "HEAD",
          ],
          "name": "users.create",
          "pattern": "/users/create",
          "request": undefined,
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['create']>",
          },
          "tokens": [],
          "validators": undefined,
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "store",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "POST",
          ],
          "name": "users.store",
          "pattern": "/users",
          "request": {
            "imports": [
              "import { InferInput } from '@vinejs/vine/types'",
            ],
            "type": "InferInput<(typeof import('#validators/user').createUserValidator)>",
          },
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['store']>",
          },
          "tokens": [],
          "validators": [
            {
              "import": {
                "specifier": "#validators/user",
                "type": "named",
                "value": "createUserValidator",
              },
              "name": "createUserValidator",
            },
          ],
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "edit",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "GET",
            "HEAD",
          ],
          "name": "users.edit",
          "pattern": "/users/:id/edit",
          "request": undefined,
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['edit']>",
          },
          "tokens": [],
          "validators": undefined,
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "update",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "PUT",
          ],
          "name": "users.update",
          "pattern": "/users/:id",
          "request": {
            "imports": [
              "import { InferInput } from '@vinejs/vine/types'",
            ],
            "type": "InferInput<(typeof import('#validators/user').updateUserValidator)>",
          },
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['update']>",
          },
          "tokens": [],
          "validators": [
            {
              "import": {
                "specifier": "#validators/user",
                "type": "named",
                "value": "updateUserValidator",
              },
              "name": "updateUserValidator",
            },
          ],
        },
      ]
    `)
  })

  test('self compute response and request types for a given route', async ({ assert, fs }) => {
    await fs.createJson('package.json', {
      imports: {
        '#controllers/*': './app/controllers/*.ts',
      },
    })

    await fs.create(
      'app/controllers/users_controller.ts',
      `
      import User from '#models/user'
      import { createUserValidator, updateUserValidator } from '#validators/user'

      export default class UsersController {
        async index({ inertia }: HttpContext) {
          return interia.render('users/list', {
            users: await User.all()
          })
        }

        async create({ inertia }: HttpContext) {
          return interia.render('auth/register')
        }

        async store({ request, response, response }: HttpContext) {
          const payload = await request.validateUsing(
            createUserValidator,
          )

          await User.create(payload)
          response.redirect().back()
        }

        async edit({ auth, inertia }: HttpContext) {
          return interia.render('users/edit', {
            user: auth.getUserOrFail(),
          })
        }

        async update({ request, auth, response, response }: HttpContext) {
          const user = auth.getUserOrFail()
          const payload = await request.validateUsing(
            updateUserValidator,
            {
              meta: { id: user.id }
            }
          )

          user.merge(payload)
          response.redirect().back()
        }
      }
    `
    )

    const source = string.toUnixSlash(fs.basePath)
    const scanner = new RoutesScanner(source, [])
    scanner.defineRequest((route) => {
      if (route.name === 'users.store') {
        return {
          imports: [`import * as z from 'zod'`],
          type: `z.output<someSchema>`,
        }
      }
    })

    scanner.defineResponse((route) => {
      if (route.name === 'users.store') {
        return {
          imports: [`import { CreateUserDto } from '#dtos/user'`],
          type: `CreateUserDto`,
        }
      }
    })

    scanner.pathsResolver.use((specifier) => {
      const [namespace, ...rest] = specifier.split('/')
      const fileName = rest.pop()
      const resolvedPath = namespace === '#controllers' ? './app/controllers' : ''
      return new URL([resolvedPath, ...rest, `${fileName}.ts`].join('/'), fs.baseUrl).href
    })

    await scanner.scan([
      {
        domain: 'root',
        methods: ['GET', 'HEAD'],
        pattern: '/users',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/users_controller')`,
          method: 'index',
        },
      },
      {
        domain: 'root',
        methods: ['GET', 'HEAD'],
        pattern: '/users/create',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/users_controller')`,
          method: 'create',
        },
      },
      {
        domain: 'root',
        methods: ['POST'],
        pattern: '/users',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/users_controller')`,
          method: 'store',
        },
      },
      {
        domain: 'root',
        methods: ['GET', 'HEAD'],
        pattern: '/users/:id/edit',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/users_controller')`,
          method: 'edit',
        },
      },
      {
        domain: 'root',
        methods: ['PUT'],
        pattern: '/users/:id',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/users_controller')`,
          method: 'update',
        },
      },
    ])

    assert.deepEqual(scanner.getControllers(), [
      join(source, 'app/controllers/users_controller.ts'),
    ])
    assert.snapshot(scanner.getScannedRoutes()).matchInline(`
      [
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "index",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "GET",
            "HEAD",
          ],
          "name": "users.index",
          "pattern": "/users",
          "request": undefined,
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['index']>",
          },
          "tokens": [],
          "validators": undefined,
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "create",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "GET",
            "HEAD",
          ],
          "name": "users.create",
          "pattern": "/users/create",
          "request": undefined,
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['create']>",
          },
          "tokens": [],
          "validators": undefined,
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "store",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "POST",
          ],
          "name": "users.store",
          "pattern": "/users",
          "request": {
            "imports": [
              "import * as z from 'zod'",
            ],
            "type": "z.output<someSchema>",
          },
          "response": {
            "imports": [
              "import { CreateUserDto } from '#dtos/user'",
            ],
            "type": "CreateUserDto",
          },
          "tokens": [],
          "validators": [
            {
              "import": {
                "specifier": "#validators/user",
                "type": "named",
                "value": "createUserValidator",
              },
              "name": "createUserValidator",
            },
          ],
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "edit",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "GET",
            "HEAD",
          ],
          "name": "users.edit",
          "pattern": "/users/:id/edit",
          "request": undefined,
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['edit']>",
          },
          "tokens": [],
          "validators": undefined,
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "update",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "PUT",
          ],
          "name": "users.update",
          "pattern": "/users/:id",
          "request": {
            "imports": [
              "import { InferInput } from '@vinejs/vine/types'",
            ],
            "type": "InferInput<(typeof import('#validators/user').updateUserValidator)>",
          },
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['update']>",
          },
          "tokens": [],
          "validators": [
            {
              "import": {
                "specifier": "#validators/user",
                "type": "named",
                "value": "updateUserValidator",
              },
              "name": "updateUserValidator",
            },
          ],
        },
      ]
    `)
  })

  test('extract types from namespaced validators import', async ({ assert, fs }) => {
    await fs.createJson('package.json', {
      imports: {
        '#controllers/*': './app/controllers/*.ts',
      },
    })

    await fs.create(
      'app/controllers/users_controller.ts',
      `
      import User from '#models/user'
      import * as userValidators from '#validators/user'

      export default class UsersController {
        async index({ inertia }: HttpContext) {
          return interia.render('users/list', {
            users: await User.all()
          })
        }

        async create({ inertia }: HttpContext) {
          return interia.render('auth/register')
        }

        async store({ request, response, response }: HttpContext) {
          const payload = await request.validateUsing(
            userValidators.create,
          )

          await User.create(payload)
          response.redirect().back()
        }

        async edit({ auth, inertia }: HttpContext) {
          return interia.render('users/edit', {
            user: auth.getUserOrFail(),
          })
        }

        async update({ request, auth, response, response }: HttpContext) {
          const user = auth.getUserOrFail()
          const payload = await request.validateUsing(
            userValidators.update,
            {
              meta: { id: user.id }
            }
          )

          user.merge(payload)
          response.redirect().back()
        }
      }
    `
    )

    const source = string.toUnixSlash(fs.basePath)
    const scanner = new RoutesScanner(source, [])
    scanner.pathsResolver.use((specifier) => {
      const [namespace, ...rest] = specifier.split('/')
      const fileName = rest.pop()
      const resolvedPath = namespace === '#controllers' ? './app/controllers' : ''
      return new URL([resolvedPath, ...rest, `${fileName}.ts`].join('/'), fs.baseUrl).href
    })

    await scanner.scan([
      {
        domain: 'root',
        methods: ['GET', 'HEAD'],
        pattern: '/users',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/users_controller')`,
          method: 'index',
        },
      },
      {
        domain: 'root',
        methods: ['GET', 'HEAD'],
        pattern: '/users/create',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/users_controller')`,
          method: 'create',
        },
      },
      {
        domain: 'root',
        methods: ['POST'],
        pattern: '/users',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/users_controller')`,
          method: 'store',
        },
      },
      {
        domain: 'root',
        methods: ['GET', 'HEAD'],
        pattern: '/users/:id/edit',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/users_controller')`,
          method: 'edit',
        },
      },
      {
        domain: 'root',
        methods: ['PUT'],
        pattern: '/users/:id',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/users_controller')`,
          method: 'update',
        },
      },
    ])

    assert.snapshot(scanner.getScannedRoutes()).matchInline(`
      [
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "index",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "GET",
            "HEAD",
          ],
          "name": "users.index",
          "pattern": "/users",
          "request": undefined,
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['index']>",
          },
          "tokens": [],
          "validators": undefined,
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "create",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "GET",
            "HEAD",
          ],
          "name": "users.create",
          "pattern": "/users/create",
          "request": undefined,
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['create']>",
          },
          "tokens": [],
          "validators": undefined,
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "store",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "POST",
          ],
          "name": "users.store",
          "pattern": "/users",
          "request": {
            "imports": [
              "import { InferInput } from '@vinejs/vine/types'",
            ],
            "type": "InferInput<(typeof import('#validators/user'))['create']>",
          },
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['store']>",
          },
          "tokens": [],
          "validators": [
            {
              "import": {
                "specifier": "#validators/user",
                "type": "namespace",
                "value": "userValidators",
              },
              "name": "userValidators.create",
            },
          ],
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "edit",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "GET",
            "HEAD",
          ],
          "name": "users.edit",
          "pattern": "/users/:id/edit",
          "request": undefined,
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['edit']>",
          },
          "tokens": [],
          "validators": undefined,
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "update",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "PUT",
          ],
          "name": "users.update",
          "pattern": "/users/:id",
          "request": {
            "imports": [
              "import { InferInput } from '@vinejs/vine/types'",
            ],
            "type": "InferInput<(typeof import('#validators/user'))['update']>",
          },
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['update']>",
          },
          "tokens": [],
          "validators": [
            {
              "import": {
                "specifier": "#validators/user",
                "type": "namespace",
                "value": "userValidators",
              },
              "name": "userValidators.update",
            },
          ],
        },
      ]
    `)
  })

  test('invalidate a controller and re-compute its routes request and response types', async ({
    assert,
    fs,
  }) => {
    await fs.createJson('package.json', {
      imports: {
        '#controllers/*': './app/controllers/*.ts',
      },
    })

    await fs.create(
      'app/controllers/users_controller.ts',
      `
      import User from '#models/user'
      import { createUserValidator } from '#validators/user'

      export default class UsersController {
        async index({ inertia }: HttpContext) {
          return interia.render('users/list', {
            users: await User.all()
          })
        }

        async store({ request, response, response }: HttpContext) {
          const payload = await request.validateUsing(
            createUserValidator,
          )

          await User.create(payload)
          response.redirect().back()
        }
      }
    `
    )

    await fs.create(
      'app/controllers/posts_controller.ts',
      `
      import Post from '#models/post'
      import { createPostValidator } from '#validators/post'

      export default class PostsController {
        async index({ inertia }: HttpContext) {
          return interia.render('posts/list', {
            posts: await Post.all()
          })
        }

        async store({ request, response, response }: HttpContext) {
          const payload = await request.validateUsing(
            createPostValidator,
          )
          await Post.create(payload)
          response.redirect().back()
        }
      }
    `
    )

    const source = string.toUnixSlash(fs.basePath)
    const scanner = new RoutesScanner(source, [])
    scanner.pathsResolver.use((specifier) => {
      const [namespace, ...rest] = specifier.split('/')
      const fileName = rest.pop()
      const resolvedPath = namespace === '#controllers' ? './app/controllers' : ''
      return new URL([resolvedPath, ...rest, `${fileName}.ts`].join('/'), fs.baseUrl).href
    })

    await scanner.scan([
      {
        domain: 'root',
        methods: ['GET', 'HEAD'],
        pattern: '/users',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/users_controller')`,
          method: 'index',
        },
      },
      {
        domain: 'root',
        methods: ['POST'],
        pattern: '/users',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/users_controller')`,
          method: 'store',
        },
      },
      {
        domain: 'root',
        methods: ['GET', 'HEAD'],
        pattern: '/posts',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/posts_controller')`,
          method: 'index',
        },
      },
      {
        domain: 'root',
        methods: ['POST'],
        pattern: '/posts',
        tokens: [],
        handler: {
          importExpression: `() => import('#controllers/posts_controller')`,
          method: 'store',
        },
      },
    ])

    assert.snapshot(scanner.getScannedRoutes()).matchInline(`
      [
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "index",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "GET",
            "HEAD",
          ],
          "name": "users.index",
          "pattern": "/users",
          "request": undefined,
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['index']>",
          },
          "tokens": [],
          "validators": undefined,
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "store",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "POST",
          ],
          "name": "users.store",
          "pattern": "/users",
          "request": {
            "imports": [
              "import { InferInput } from '@vinejs/vine/types'",
            ],
            "type": "InferInput<(typeof import('#validators/user').createUserValidator)>",
          },
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['store']>",
          },
          "tokens": [],
          "validators": [
            {
              "import": {
                "specifier": "#validators/user",
                "type": "named",
                "value": "createUserValidator",
              },
              "name": "createUserValidator",
            },
          ],
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/posts_controller",
              "type": "default",
              "value": "PostsController",
            },
            "method": "index",
            "name": "PostsController",
            "path": "${join(source, '/app/controllers/posts_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "GET",
            "HEAD",
          ],
          "name": "posts.index",
          "pattern": "/posts",
          "request": undefined,
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/posts_controller').default['index']>",
          },
          "tokens": [],
          "validators": undefined,
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/posts_controller",
              "type": "default",
              "value": "PostsController",
            },
            "method": "store",
            "name": "PostsController",
            "path": "${join(source, '/app/controllers/posts_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "POST",
          ],
          "name": "posts.store",
          "pattern": "/posts",
          "request": {
            "imports": [
              "import { InferInput } from '@vinejs/vine/types'",
            ],
            "type": "InferInput<(typeof import('#validators/post').createPostValidator)>",
          },
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/posts_controller').default['store']>",
          },
          "tokens": [],
          "validators": [
            {
              "import": {
                "specifier": "#validators/post",
                "type": "named",
                "value": "createPostValidator",
              },
              "name": "createPostValidator",
            },
          ],
        },
      ]
    `)

    /**
     * Let's update both the controllers and invalidate them
     * one by one
     */
    await fs.create(
      'app/controllers/users_controller.ts',
      `
      import User from '#models/user'
      import { createUser } from '#validators/user'

      export default class UsersController {
        async index({ inertia }: HttpContext) {
          return interia.render('users/list', {
            users: await User.all()
          })
        }

        async store({ request, response, response }: HttpContext) {
          const payload = await request.validateUsing(
            createUser,
          )

          await User.create(payload)
          response.redirect().back()
        }
      }
    `
    )

    await fs.create(
      'app/controllers/posts_controller.ts',
      `
      import Post from '#models/post'

      export default class PostsController {
        async index({ inertia }: HttpContext) {
          return interia.render('posts/list', {
            posts: await Post.all()
          })
        }
      }
    `
    )

    await scanner.invalidate(join(source, 'app/controllers/users_controller.ts'))
    assert.snapshot(scanner.getScannedRoutes()).matchInline(`
      [
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "index",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "GET",
            "HEAD",
          ],
          "name": "users.index",
          "pattern": "/users",
          "request": undefined,
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['index']>",
          },
          "tokens": [],
          "validators": undefined,
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "store",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "POST",
          ],
          "name": "users.store",
          "pattern": "/users",
          "request": {
            "imports": [
              "import { InferInput } from '@vinejs/vine/types'",
            ],
            "type": "InferInput<(typeof import('#validators/user').createUser)>",
          },
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['store']>",
          },
          "tokens": [],
          "validators": [
            {
              "import": {
                "specifier": "#validators/user",
                "type": "named",
                "value": "createUser",
              },
              "name": "createUser",
            },
          ],
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/posts_controller",
              "type": "default",
              "value": "PostsController",
            },
            "method": "index",
            "name": "PostsController",
            "path": "${join(source, '/app/controllers/posts_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "GET",
            "HEAD",
          ],
          "name": "posts.index",
          "pattern": "/posts",
          "request": undefined,
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/posts_controller').default['index']>",
          },
          "tokens": [],
          "validators": undefined,
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/posts_controller",
              "type": "default",
              "value": "PostsController",
            },
            "method": "store",
            "name": "PostsController",
            "path": "${join(source, '/app/controllers/posts_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "POST",
          ],
          "name": "posts.store",
          "pattern": "/posts",
          "request": {
            "imports": [
              "import { InferInput } from '@vinejs/vine/types'",
            ],
            "type": "InferInput<(typeof import('#validators/post').createPostValidator)>",
          },
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/posts_controller').default['store']>",
          },
          "tokens": [],
          "validators": [
            {
              "import": {
                "specifier": "#validators/post",
                "type": "named",
                "value": "createPostValidator",
              },
              "name": "createPostValidator",
            },
          ],
        },
      ]
    `)

    await scanner.invalidate(join(source, 'app/controllers/posts_controller.ts'))
    assert.snapshot(scanner.getScannedRoutes()).matchInline(`
      [
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "index",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "GET",
            "HEAD",
          ],
          "name": "users.index",
          "pattern": "/users",
          "request": undefined,
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['index']>",
          },
          "tokens": [],
          "validators": undefined,
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/users_controller",
              "type": "default",
              "value": "UsersController",
            },
            "method": "store",
            "name": "UsersController",
            "path": "${join(source, '/app/controllers/users_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "POST",
          ],
          "name": "users.store",
          "pattern": "/users",
          "request": {
            "imports": [
              "import { InferInput } from '@vinejs/vine/types'",
            ],
            "type": "InferInput<(typeof import('#validators/user').createUser)>",
          },
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/users_controller').default['store']>",
          },
          "tokens": [],
          "validators": [
            {
              "import": {
                "specifier": "#validators/user",
                "type": "named",
                "value": "createUser",
              },
              "name": "createUser",
            },
          ],
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/posts_controller",
              "type": "default",
              "value": "PostsController",
            },
            "method": "index",
            "name": "PostsController",
            "path": "${join(source, '/app/controllers/posts_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "GET",
            "HEAD",
          ],
          "name": "posts.index",
          "pattern": "/posts",
          "request": undefined,
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/posts_controller').default['index']>",
          },
          "tokens": [],
          "validators": undefined,
        },
        {
          "controller": {
            "import": {
              "specifier": "#controllers/posts_controller",
              "type": "default",
              "value": "PostsController",
            },
            "method": "store",
            "name": "PostsController",
            "path": "${join(source, '/app/controllers/posts_controller.ts')}",
          },
          "domain": "root",
          "methods": [
            "POST",
          ],
          "name": "posts.store",
          "pattern": "/posts",
          "request": undefined,
          "response": {
            "imports": [],
            "type": "ReturnType<import('#controllers/posts_controller').default['store']>",
          },
          "tokens": [],
          "validators": undefined,
        },
      ]
    `)
  })

  test('do not fail when route does not have a controller based handler', async ({
    assert,
    fs,
  }) => {
    await fs.createJson('package.json', {
      imports: {
        '#controllers/*': './app/controllers/*.ts',
      },
    })

    const source = string.toUnixSlash(fs.basePath)
    const scanner = new RoutesScanner(source, [])
    scanner.pathsResolver.use((specifier) => {
      const [namespace, ...rest] = specifier.split('/')
      const fileName = rest.pop()
      const resolvedPath = namespace === '#controllers' ? './app/controllers' : ''
      return new URL([resolvedPath, ...rest, `${fileName}.ts`].join('/'), fs.baseUrl).href
    })

    await scanner.scan([
      {
        name: 'users.index',
        domain: 'root',
        methods: ['GET', 'HEAD'],
        pattern: '/users',
        tokens: [],
      },
    ])

    assert.deepEqual(scanner.getControllers(), [])
    assert.snapshot(scanner.getScannedRoutes()).matchInline(`
      [
        {
          "domain": "root",
          "methods": [
            "GET",
            "HEAD",
          ],
          "name": "users.index",
          "pattern": "/users",
          "request": undefined,
          "response": undefined,
          "tokens": [],
        },
      ]
    `)
  })

  test('skip route if it does not have a name', async ({ assert, fs }) => {
    await fs.createJson('package.json', {
      imports: {
        '#controllers/*': './app/controllers/*.ts',
      },
    })

    const source = string.toUnixSlash(fs.basePath)
    const scanner = new RoutesScanner(source, [])
    scanner.pathsResolver.use((specifier) => {
      const [namespace, ...rest] = specifier.split('/')
      const fileName = rest.pop()
      const resolvedPath = namespace === '#controllers' ? './app/controllers' : ''
      return new URL([resolvedPath, ...rest, `${fileName}.ts`].join('/'), fs.baseUrl).href
    })

    await scanner.scan([
      {
        domain: 'root',
        methods: ['GET', 'HEAD'],
        pattern: '/users',
        tokens: [],
      },
    ])

    assert.deepEqual(scanner.getControllers(), [])
    assert.snapshot(scanner.getScannedRoutes()).matchInline('[]')
  })

  test('skip routes using filter fn', async ({ assert, fs }) => {
    await fs.createJson('package.json', {
      imports: {
        '#controllers/*': './app/controllers/*.ts',
      },
    })

    const source = string.toUnixSlash(fs.basePath)
    const scanner = new RoutesScanner(source, [])
    scanner.pathsResolver.use((specifier) => {
      const [namespace, ...rest] = specifier.split('/')
      const fileName = rest.pop()
      const resolvedPath = namespace === '#controllers' ? './app/controllers' : ''
      return new URL([resolvedPath, ...rest, `${fileName}.ts`].join('/'), fs.baseUrl).href
    })

    scanner.filter((route) => {
      return route.name !== 'users.index'
    })

    await scanner.scan([
      {
        domain: 'root',
        name: 'users.index',
        methods: ['GET', 'HEAD'],
        pattern: '/users',
        tokens: [],
      },
      {
        domain: 'root',
        name: 'users.show',
        methods: ['GET', 'HEAD'],
        pattern: '/users/:id',
        tokens: [],
      },
    ])

    assert.deepEqual(scanner.getControllers(), [])
    assert.snapshot(scanner.getScannedRoutes()).matchInline(`
      [
        {
          "domain": "root",
          "methods": [
            "GET",
            "HEAD",
          ],
          "name": "users.show",
          "pattern": "/users/:id",
          "request": undefined,
          "response": undefined,
          "tokens": [],
        },
      ]
    `)
  })
})
