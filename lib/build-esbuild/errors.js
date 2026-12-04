/**
 * @import esbuild from 'esbuild'
 */

/**
 * Convert an esbuild diagnostic into plain data that survives error inspection,
 * structured logging, and serialization across process boundaries.
 *
 * @param {esbuild.Message} message
 */
export function serializeEsbuildMessage (message) {
  return {
    id: message.id,
    pluginName: message.pluginName,
    text: message.text,
    location: message.location ? { ...message.location } : null,
    notes: message.notes.map(note => ({
      text: note.text,
      location: note.location ? { ...note.location } : null,
    })),
    detail: message.detail instanceof Error
      ? { name: message.detail.name, message: message.detail.message, stack: message.detail.stack }
      : message.detail == null ? message.detail : String(message.detail),
  }
}

/**
 * Materialize esbuild's accessor-backed errors and warnings as enumerable arrays.
 * Non-esbuild errors are returned unchanged.
 *
 * @param {unknown} value
 * @returns {Error}
 */
export function serializeEsbuildError (value) {
  if (!(value instanceof Error)) return new Error(String(value))

  const failure = /** @type {Error & { errors?: esbuild.Message[], warnings?: esbuild.Message[] }} */ (value)
  if (!Array.isArray(failure.errors) && !Array.isArray(failure.warnings)) return value

  const serialized = new Error(value.message)
  serialized.name = value.name
  if (value.stack) serialized.stack = value.stack
  Object.assign(serialized, {
    errors: (failure.errors ?? []).map(serializeEsbuildMessage),
    warnings: (failure.warnings ?? []).map(serializeEsbuildMessage),
  })
  return serialized
}
