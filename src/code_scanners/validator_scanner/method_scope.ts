/*
 * @adonisjs/assembler
 *
 * (c) AdonisJS
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

import { removeSlashes } from 'slashes'
import type { SgNode } from '@ast-grep/napi'

/** Unwrap syntax that preserves the value. Never descend into factories or conditionals. */
export function unwrap(node: SgNode | null | undefined): SgNode | undefined {
  if (node?.is('type_assertion')) {
    return unwrap(
      node.namedChildren().find((child) => !child.is('type_arguments') && !child.is('comment'))
    )
  }

  if (
    node?.is('parenthesized_expression') ||
    node?.is('non_null_expression') ||
    node?.is('as_expression') ||
    node?.is('satisfies_expression')
  ) {
    return unwrap(node.namedChildren().find((child) => !child.is('comment')))
  }

  return node ?? undefined
}

export function stringValue(node: SgNode) {
  const text = node.text().slice(1, -1)

  return text.includes('\\') ? removeSlashes(text) : text
}

export function propertyName(node: SgNode | undefined) {
  if (node?.is('member_expression')) {
    const property = node.field('property')

    // Private fields cannot be referenced from the generated registry.
    if (property?.is('property_identifier')) {
      return property.text()
    }
  }

  if (node?.is('subscript_expression') || node?.is('computed_property_name')) {
    const index = unwrap(
      node.field('index') ?? node.namedChildren().find((child) => !child.is('comment'))
    )

    if (!index?.is('string')) {
      return
    }

    // Only identifier keys can round-trip through ScannedValidator's dotted name.
    const key = stringValue(index)

    if (/^[$_\p{ID_Start}][$_\p{ID_Continue}]*$/u.test(key)) {
      return key
    }
  }
}

export function reference(node: SgNode | null | undefined): string | undefined {
  const value = unwrap(node)

  if (value?.is('identifier') || value?.is('this') || value?.is('shorthand_property_identifier')) {
    return value.text()
  }

  if (value?.is('member_expression') || value?.is('subscript_expression')) {
    const object = reference(value.field('object'))
    const property = propertyName(value)

    if (object && property) {
      return `${object}.${property}`
    }
  }
}

/** Declarations and assignments share the same patterns. Keys and defaults are not targets. */
function* bindingTargets(pattern: SgNode | null): Generator<SgNode> {
  const target = unwrap(pattern)

  if (!target) {
    return
  }

  // Parenthesized targets make the parser emit expression nodes instead
  // of pattern nodes for the surrounding destructuring assignment.
  switch (target.kind()) {
    case 'object':
    case 'array':
    case 'spread_element':
    case 'object_pattern':
    case 'array_pattern':
    case 'rest_pattern':
      for (const child of target.namedChildren()) {
        yield* bindingTargets(child)
      }
      break
    case 'pair':
    case 'pair_pattern':
      yield* bindingTargets(target.field('value'))
      break
    case 'assignment_expression':
    case 'assignment_pattern':
    case 'object_assignment_pattern':
      yield* bindingTargets(target.field('left'))
      break
    default:
      yield target
  }
}

function binds(pattern: SgNode | null, name: string) {
  return bindingTargets(pattern).some((target) => target.text() === name)
}

/** Resolve names only as far as the handler parameter or the module boundary. */
export class MethodScope {
  #method: SgNode
  #parameter?: SgNode
  #property: 'request' | 'message'
  #parameterWrites = new Map<string, number>()
  #messageWrite?: number
  #bindings = new Map<number, SgNode[]>()

  constructor(method: SgNode, property: 'request' | 'message') {
    this.#method = method
    this.#property = property

    // TypeScript erases the explicit `this` parameter before invocation.
    this.#parameter = method
      .field('parameters')
      ?.namedChildren()
      .map((node) => node.field('pattern'))
      .find((pattern): pattern is SgNode => !!pattern && !pattern.is('this'))

    const writes = this.#indexBindings()

    if (property === 'message' && this.#parameter) {
      for (const write of writes) {
        for (const target of bindingTargets(write.field('left'))) {
          this.#trackWrite(write, target)
        }
      }
    }
  }

  /**
   * Index declarations before resolving any names. A declaration can hide
   * an import even when it appears after the call in the same block.
   */
  #indexBindings() {
    const declarations = this.#method.findAll({
      rule: {
        any: [
          { kind: 'variable_declarator' },
          { kind: 'assignment_expression' },
          { kind: 'augmented_assignment_expression' },
          { kind: 'for_in_statement' },
          { kind: 'class_declaration' },
          { kind: 'abstract_class_declaration' },
          { kind: 'enum_declaration' },
          { kind: 'function_declaration' },
          { kind: 'generator_function_declaration' },
        ],
      },
    })
    const writes: SgNode[] = []

    for (const node of declarations) {
      if (node.is('assignment_expression') && node.children().some((child) => child.is('using'))) {
        this.#registerUsing(node)
        continue
      }

      const loop = node.is('for_in_statement')
      const declaration = node.is('variable_declarator') ? node.parent()! : node
      const kind = declaration.field('kind')
      const assignment =
        node.is('assignment_expression') || node.is('augmented_assignment_expression')

      if (assignment || (loop && !kind)) {
        writes.push(node)
        continue
      }

      const binding = node.field(loop ? 'left' : 'name')

      if (!binding) {
        continue
      }

      let owner = loop ? node : declaration.parent()!

      if (declaration.is('variable_declaration') || kind?.is('var')) {
        // var escapes nested blocks but not a function or a class static block.
        owner = declaration
          .ancestors()
          .find(
            (scope) =>
              scope.is('class_static_block') ||
              scope.is('arrow_function') ||
              scope.field('parameters')
          )!
      }

      this.#register(owner, binding)
    }

    return writes
  }

  /**
   * The grammar represents `await using a = x, b = y` as assignments,
   * with the `using` token on the first assignment only.
   */
  #registerUsing(node: SgNode) {
    const owner = node
      .ancestors()
      .find(
        (scope) =>
          scope.is('statement_block') || scope.is('switch_body') || scope.is('for_statement')
      )

    if (!owner) {
      return
    }

    this.#register(owner, node.field('left')!)

    const parent = node.parent()!
    const list = parent.is('await_expression') ? parent.parent() : parent

    if (list?.is('sequence_expression')) {
      for (const next of list.namedChildren().slice(1)) {
        if (next.is('assignment_expression')) {
          this.#register(owner, next.field('left')!)
        }
      }
    }
  }

  /**
   * Reassigning `ctx` only changes the parameter. Writing `ctx.message`
   * changes the property for every alias of the same context.
   */
  #trackWrite(write: SgNode, target: SgNode) {
    if (
      target.is('identifier') ||
      target.is('shorthand_property_identifier') ||
      target.is('shorthand_property_identifier_pattern')
    ) {
      const name = target.text()
      const binding = this.#lookup(write, name).next().value

      if (binding?.id() === this.#parameter?.id() && !this.#parameterWrites.has(name)) {
        this.#parameterWrites.set(name, write.range().start.index)
      }

      return
    }

    const path = reference(target)

    if (!path?.endsWith('.message')) {
      return
    }

    const binding = this.#lookup(write, path.split('.')[0]).next().value

    if (binding && this.#resolve(binding, path, write) === 'resolved') {
      this.#messageWrite ??= write.range().start.index
    }
  }

  #register(owner: SgNode, binding: SgNode) {
    // All cases share one lexical scope unless a case has its own block.
    if (owner.is('switch_case') || owner.is('switch_default')) {
      owner = owner.parent()!
    }

    const bindings = this.#bindings.get(owner.id()) ?? []
    bindings.push(binding)
    this.#bindings.set(owner.id(), bindings)
  }

  /** A property may be destructured more than once, each time under a different name. */
  #bindsProperty(pattern: SgNode, receiver: string) {
    for (const field of pattern.namedChildren()) {
      const key = field.field('key') ?? field.field('left') ?? field
      let property = key.text()

      if (key.is('string')) {
        property = stringValue(key)
      } else if (key.is('computed_property_name')) {
        property = propertyName(key) ?? ''
      }

      if (property !== this.#property) {
        continue
      }

      const value = field.field('value') ?? key
      const binding = value.field('left') ?? value

      if (binding.text() === receiver) {
        return true
      }
    }

    return false
  }

  /** Walk outwards so a nearer declaration can mask a known receiver or import. */
  *#lookup(call: SgNode, name: string): Generator<SgNode, undefined> {
    for (const scope of call.ancestors()) {
      const binding = this.#bindings.get(scope.id())?.find((pattern) => binds(pattern, name))

      if (binding) {
        yield binding
      }

      const single = scope.field('parameter')

      if (single && binds(single, name)) {
        yield single
      }

      for (const param of scope.field('parameters')?.namedChildren() ?? []) {
        const pattern = param.field('pattern')

        if (pattern && binds(pattern, name)) {
          yield pattern
        }
      }

      if (scope.id() === this.#method.id()) {
        return
      }

      if (
        (scope.is('function_expression') || scope.is('generator_function') || scope.is('class')) &&
        binds(scope.field('name'), name)
      ) {
        yield scope.field('name')!
      }
    }
  }

  shadowed(call: SgNode, name: string) {
    return !this.#lookup(call, name).next().done
  }

  /** Follow initializers in their own scope, never in the caller's scope. */
  #resolve(
    pattern: SgNode,
    receiver: string,
    use: SgNode,
    seen?: Set<number>
  ): 'resolved' | 'unresolved' | undefined {
    if (pattern.id() === this.#parameter?.id()) {
      const matches = pattern.is('identifier')
        ? receiver === `${pattern.text()}.${this.#property}`
        : pattern.is('object_pattern') && this.#bindsProperty(pattern, receiver)

      if (!matches) {
        return
      }

      const firstWrite = this.#parameterWrites.get(receiver.split('.')[0])

      if (firstWrite !== undefined && use.range().start.index > firstWrite) {
        return 'unresolved'
      }

      return this.#checkMessageRead(receiver, use)
    }

    const declaration = pattern.parent()

    if (!declaration?.is('variable_declarator')) {
      return
    }

    seen ??= new Set()

    if (seen.has(pattern.id())) {
      return 'unresolved'
    }

    seen.add(pattern.id())

    let value = unwrap(declaration.field('value'))
    let suffix: string

    if (pattern.is('object_pattern') && this.#bindsProperty(pattern, receiver)) {
      suffix = `.${this.#property}`
    } else if (pattern.is('identifier')) {
      suffix = receiver.slice(pattern.text().length)

      // `const m = ctx.message` and `const { message: m } = ctx` have the same origin.
      if (!suffix && value && propertyName(value) === this.#property) {
        value = unwrap(value.field('object'))
        suffix = `.${this.#property}`
      }
    } else {
      return
    }

    if (!value) {
      return
    }

    const source = reference(value)

    if (this.#property === 'request' && suffix === '.request') {
      const fromAsyncLocalStorage =
        value.is('call_expression') &&
        reference(value.field('function')) === 'HttpContext.getOrFail'

      if (source === 'this.ctx' || fromAsyncLocalStorage) {
        return 'resolved'
      }
    }

    if (!source) {
      return
    }

    const origin = this.#lookup(value, source.split('.')[0]).next().value

    if (!origin) {
      return
    }

    const resolution = this.#resolve(origin, source + suffix, value, seen)

    if (resolution !== 'resolved') {
      return resolution
    }

    if (this.#property === 'message' && !declaration.parent()?.field('kind')?.is('const')) {
      return 'unresolved'
    }

    return this.#checkMessageRead(receiver, use)
  }

  /** A captured message keeps its value; a context alias reads the property at use time. */
  #checkMessageRead(receiver: string, use: SgNode) {
    if (
      this.#messageWrite !== undefined &&
      receiver.endsWith('.message') &&
      use.range().start.index > this.#messageWrite
    ) {
      return 'unresolved'
    }

    return 'resolved'
  }

  receiver(call: SgNode, object: SgNode, name: string | undefined) {
    if (name) {
      let hidden = false
      for (const binding of this.#lookup(call, name.split('.')[0])) {
        const match = this.#resolve(binding, name, call)

        if (match) {
          return hidden ? 'shadowed' : match
        }

        hidden = true
      }
    }

    // HTTP also supports injected contexts, ALS and local request bindings.
    if (
      this.#property === 'request' &&
      (name === 'request' || object.field('property')?.text() === 'request')
    ) {
      return 'resolved'
    }
  }
}
