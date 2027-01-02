/*
 * @adonisjs/assembler
 *
 * (c) AdonisJS
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

import { relative } from 'node:path'
import string from '@poppinss/utils/string'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { SgNode } from '@ast-grep/napi'

import { isRelative } from '../../paths.ts'
import { ValidatorReference } from './validator_reference.ts'
import { MethodScope, propertyName, reference, stringValue, unwrap } from './method_scope.ts'
import { VirtualFileSystem } from '../../virtual_file_system.ts'
import type {
  ScannedValidator,
  ValidatorScanTarget,
  HttpValidatorDiagnostic,
  HttpValidatorScanResult,
  SocketValidatorScanResult,
} from '../../types/code_scanners.ts'

function firstChild(node: SgNode | null) {
  return node?.namedChildren().find((child) => !child.is('comment'))
}

/**
 * Scan controller methods without loading the module or invoking TypeScript.
 * HTTP collects references for Tuyau's request union. Socket only considers
 * validateUsing calls on the first parameter's message.
 *
 * @example
 * const scanner = new ValidatorScanner(appRoot)
 * const { validator, diagnostics } = await scanner.scanSocket({
 *   path: '/app/handlers/chat.ts', specifier: '#handlers/chat', method: 'post'
 * })
 */
export class ValidatorScanner {
  #appRoot: string
  #vfs: VirtualFileSystem
  #importsByRoot = new WeakMap<SgNode, Map<string, ScannedValidator['import']>>()

  constructor(appRoot: string) {
    this.#appRoot = appRoot
    this.#vfs = new VirtualFileSystem(appRoot)
  }

  /** A default export can reference a declaration elsewhere in the same module. */
  #controller(root: SgNode, http: boolean) {
    const statements = root.namedChildren()
    const classes = statements
      .map((node) => node.field('declaration') ?? node)
      .filter((node) => node.is('class_declaration') || node.is('abstract_class_declaration'))

    for (const statement of statements) {
      if (!statement.is('export_statement')) {
        continue
      }

      const direct = statement.children().some((child) => child.is('default'))
      const alias = statement
        .namedChildren()
        .find((node) => node.is('export_clause'))
        ?.namedChildren()
        .find((item) => item.field('alias')?.text() === 'default')

      if (!direct && !alias) {
        continue
      }

      // A re-export points outside the module we are inspecting.
      if (statement.field('source')) {
        return
      }

      const value = unwrap(
        statement.field('declaration') ?? statement.field('value') ?? alias?.field('name')
      )

      if (
        value?.is('class') ||
        value?.is('class_declaration') ||
        value?.is('abstract_class_declaration')
      ) {
        return value
      }

      if (!value?.is('identifier')) {
        return
      }

      return classes.find((node) => node.field('name')?.text() === value.text())
    }

    // Legacy HTTP scans also accept a file containing a standalone controller.
    if (http && classes.length === 1) {
      return classes[0]
    }
  }

  /** Share imports across methods until the VFS replaces the file's AST. */
  #imports(root: SgNode, path: string) {
    const cached = this.#importsByRoot.get(root)

    if (cached) {
      return cached
    }

    const imports = new Map<string, ScannedValidator['import']>()
    for (const statement of root.namedChildren()) {
      if (
        !statement.is('import_statement') ||
        statement.children().some((node) => node.is('type'))
      ) {
        continue
      }

      const clause = statement.namedChildren().find((node) => node.is('import_clause'))
      const source = statement.field('source')

      if (!clause || !source) {
        continue
      }

      let specifier = stringValue(source)

      if (!specifier) {
        continue
      }

      if (isRelative(specifier)) {
        const file = fileURLToPath(new URL(specifier, pathToFileURL(path)))
        specifier = string.toUnixSlash(relative(this.#appRoot, file))
      }

      for (const binding of clause.namedChildren()) {
        if (binding.is('identifier')) {
          const value = binding.text()
          imports.set(value, { type: 'default', value, specifier })
          continue
        }

        if (binding.is('namespace_import')) {
          const value = firstChild(binding)!.text()
          imports.set(value, { type: 'namespace', value, specifier })
          continue
        }

        if (!binding.is('named_imports')) {
          continue
        }

        for (const item of binding.namedChildren()) {
          const name = item.field('name')

          if (!name || item.children().some((child) => child.is('type'))) {
            continue
          }

          const value = name.is('string') ? stringValue(name) : name.text()
          const localName = item.field('alias')?.text() ?? value
          imports.set(localName, { type: 'named', value, specifier })
        }
      }
    }

    this.#importsByRoot.set(root, imports)

    return imports
  }

  #isPublicStaticField(members: SgNode[], field: string) {
    return members.some((member) => {
      if (!member.is('public_field_definition') || member.field('name')?.text() !== field) {
        return false
      }

      const children = member.children()

      return (
        children.some((child) => child.is('static')) &&
        !children.some((child) => child.is('accessibility_modifier') && child.text() !== 'public')
      )
    })
  }

  #vineOptions(options: SgNode) {
    let schema: SgNode | undefined
    let hasData = false

    for (const field of options.namedChildren()) {
      const key = field.field('key')

      // A spread can supply data or replace an earlier schema. Only a later
      // explicit schema makes the reference certain again.
      if (field.is('spread_element') || key?.is('computed_property_name')) {
        hasData = true

        if (schema) {
          schema = options
        }

        continue
      }

      const name = key?.is('string') ? stringValue(key) : (key ?? field).text()

      if (name === 'schema') {
        schema = field.field('value') ?? field
      } else if (name === 'data') {
        hasData = true
      }
    }

    return { schema, hasData }
  }

  /**
   * Resolve the argument of validateUsing and Vine calls, or the receiver
   * of a direct schema.validate call. Ignore unrelated calls in the handler.
   */
  #inspectCalls(
    method: SgNode,
    diagnostics: HttpValidatorDiagnostic[],
    imports: Map<string, ScannedValidator['import']>,
    http: boolean
  ) {
    let scope: MethodScope | undefined
    const references: string[] = []
    const direct: string[] = []
    const calls = method.field('body')!.findAll({ rule: { kind: 'call_expression' } })

    for (const call of calls) {
      const callee = unwrap(call.field('function'))
      const object = unwrap(callee?.field('object'))
      const action = propertyName(callee)

      if (!object || !action) {
        continue
      }

      const usesContext = action === 'validateUsing' || (http && action === 'tryValidateUsing')
      const usesSchema = http && (action === 'validate' || action === 'tryValidate')

      if (!usesContext && !usesSchema) {
        continue
      }

      scope ??= new MethodScope(method, http ? 'request' : 'message')
      const receiver = reference(object)
      let expression: SgNode | undefined

      if (usesContext) {
        const resolution = scope.receiver(call, object, receiver)

        if (!resolution) {
          continue
        }

        if (resolution !== 'resolved') {
          diagnostics.push({ reason: resolution, expression: receiver!.split('.')[0] })
          continue
        }

        expression = firstChild(call.field('arguments'))
      } else if (receiver) {
        const client = imports.get(receiver)
        const argument = unwrap(firstChild(call.field('arguments')))
        const options = argument?.is('object') ? this.#vineOptions(argument) : undefined
        const importsVine =
          client?.specifier === '@vinejs/vine' &&
          (client.type === 'default' || client.value === 'default')

        // A validator named `vine` can accept a payload with a `schema` field.
        // Require both Vine options before treating an app import as a client.
        const usesVineOptions =
          receiver === 'vine' && (!client || (options?.schema && options.hasData))

        if (importsVine || usesVineOptions) {
          if (scope.shadowed(call, receiver)) {
            diagnostics.push({ reason: 'shadowed', expression: receiver })
            continue
          }

          expression = options?.schema ?? argument
        } else if (action === 'validate') {
          expression = object
        } else {
          continue
        }
      } else {
        continue
      }

      const name = reference(expression)

      if (!name) {
        diagnostics.push({ reason: 'unresolved', expression: expression?.text() ?? call.text() })
      } else if (scope.shadowed(call, name.split('.')[0])) {
        diagnostics.push({ reason: 'shadowed', expression: name })
      } else if (expression === object) {
        direct.push(name)
      } else {
        references.push(name)
      }
    }

    // Preserve the order of Tuyau's union: argument validators before direct usages.
    return references.concat(direct)
  }

  async #scan(
    { path, specifier, method }: ValidatorScanTarget,
    protocol: 'http' | 'socket'
  ): Promise<HttpValidatorScanResult> {
    const http = protocol === 'http'
    const root = await this.#vfs.get(path)
    const controller = this.#controller(root, http)
    const members = controller?.field('body')?.namedChildren() ?? []
    const handler = members.find(
      (member) =>
        member.is('method_definition') &&
        member.field('name')?.text() === method &&
        !member.children().some((child) => child.is('static') || child.is('get') || child.is('set'))
    )

    if (!handler) {
      return { validators: [], diagnostics: [{ reason: 'unresolved', expression: method }] }
    }

    const result: HttpValidatorScanResult = { validators: [], diagnostics: [] }
    const imports = this.#imports(root, path)
    const references = this.#inspectCalls(handler, result.diagnostics, imports, http)
    const className = controller?.field('name')?.text()

    for (const name of references) {
      const [binding, ...fields] = name.split('.')
      let info = imports.get(binding)

      // HTTP indexes the controller type, including inherited properties and getters.
      if (
        binding === className &&
        fields.length &&
        (http || this.#isPublicStaticField(members, fields[0]))
      ) {
        info = { type: 'default', value: binding, specifier }
      }

      if (!info || (info.type === 'namespace' && !fields.length)) {
        result.diagnostics.push({ reason: 'unresolved', expression: name })
        continue
      }

      // Callers can edit their results without changing the shared import index.
      result.validators.push({ name, import: { ...info } })
    }

    return result
  }

  /** Drop the cached syntax tree for one source file or all files. */
  invalidate(path?: string) {
    this.#vfs.invalidate(path)
  }

  /** Keep all resolved request validators, even when some references cannot be resolved. */
  scanHttp(target: ValidatorScanTarget): Promise<HttpValidatorScanResult> {
    return this.#scan(target, 'http')
  }

  /** Return a message validator only when every reference resolves to the same export. */
  async scanSocket(target: ValidatorScanTarget): Promise<SocketValidatorScanResult> {
    const { validators, diagnostics } = await this.#scan(target, 'socket')
    const result: SocketValidatorScanResult = { diagnostics }
    const exportsSeen = new Set<string>()

    for (const validator of validators) {
      const key = new ValidatorReference(validator).key

      if (exportsSeen.has(key)) {
        continue
      }

      if (exportsSeen.size) {
        result.diagnostics.push({ reason: 'multiple', expression: validator.name })
      }

      exportsSeen.add(key)
    }

    if (exportsSeen.size === 1 && !diagnostics.length) {
      result.validator = validators[0]
    }

    return result
  }
}
