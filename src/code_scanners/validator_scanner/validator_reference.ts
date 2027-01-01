/*
 * @adonisjs/assembler
 *
 * (c) AdonisJS
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

import type { ScannedValidator } from '../../types/code_scanners.ts'

/** Resolve a local binding to its exported path without loading the module. */
export class ValidatorReference {
  #specifier: string
  #export?: string
  #fields: string[]

  constructor({ name, import: info }: ScannedValidator) {
    this.#specifier = info.specifier
    this.#fields = name.split('.').slice(1)

    if (info.type !== 'namespace') {
      this.#export = info.type === 'default' ? 'default' : info.value
    }
  }

  get key() {
    // A quoted export containing a dot is a single segment.
    const path = this.#export === undefined ? this.#fields : [this.#export, ...this.#fields]

    return JSON.stringify([this.#specifier, ...path])
  }

  get typeExpression() {
    const specifier = JSON.stringify(this.#specifier).slice(1, -1).replaceAll("'", "\\'")
    let access = ''

    if (this.#export !== undefined) {
      access = /^[$_\p{ID_Start}][$_\p{ID_Continue}]*$/u.test(this.#export)
        ? `.${this.#export}`
        : `[${JSON.stringify(this.#export)}]`
    }

    const fields = this.#fields.map((field) => `['${field}']`).join('')

    return `(typeof import('${specifier}')${access})${fields}`
  }
}
