/*
 * @adonisjs/assembler
 *
 * (c) AdonisJS
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

/** Check whether a module specifier starts with `./` or `../`. */
export function isRelative(pathValue: string) {
  return pathValue.startsWith('./') || pathValue.startsWith('../')
}

/** Remove the last extension from a file path. */
export function removeExtension(filePath: string) {
  return filePath.substring(0, filePath.lastIndexOf('.'))
}
