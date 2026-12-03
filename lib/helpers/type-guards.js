/**
 * @param {unknown} value
 * @returns {value is object}
 */
export function isObject (value) {
  return value !== null && typeof value === 'object'
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isPlainObject (value) {
  return isObject(value) && !Array.isArray(value)
}

/**
 * @param {unknown} value
 * @returns {value is function}
 */
export function isFunction (value) {
  return value !== null && typeof value === 'function'
}

/**
 * Check whether a value is an array containing only strings, such as
 * serialized CLI option lists or IPC payloads.
 * @param {unknown} value
 * @returns {value is string[]}
 */
export function isStringArray (value) {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

/**
 * @param {unknown} value
 * @returns {value is AsyncIterable<unknown>}
 */
export function isAsyncIterable (value) {
  return isObject(value) &&
    Symbol.asyncIterator in value &&
    isFunction(value[Symbol.asyncIterator])
}
