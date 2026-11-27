// @ts-check
// Canonical MSBuild diagnostics: `origin: error CFWxxxx: text` is picked up by the Exec task and shown as a build error.

/**
 * @param {string} code
 * @param {string} message
 * @param {string} [origin] file path or tool name
 */
export function formatError(code, message, origin = "cfw") {
  return `${origin}: error ${code}: ${message.replace(/\r?\n/g, " ")}`;
}

/**
 * @param {string} code
 * @param {string} message
 * @param {string} [origin]
 */
export function formatWarning(code, message, origin = "cfw") {
  return `${origin}: warning ${code}: ${message.replace(/\r?\n/g, " ")}`;
}

/** Prints an error line to stderr. */
export const error = (/** @type {string} */ code, /** @type {string} */ message, /** @type {string} */ [origin] = "") => console.error(formatError(code, message, origin || undefined));
/** Prints a warning line to stdout (MSBuild reads both streams). */
export const warn = (/** @type {string} */ code, /** @type {string} */ message, /** @type {string} */ [origin] = "") => console.log(formatWarning(code, message, origin || undefined));
