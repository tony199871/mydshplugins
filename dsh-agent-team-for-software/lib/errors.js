/** Domain error type shared by the pure orchestration libraries. */

export class TeamError extends Error {
  /**
   * @param {string} message - human-readable failure.
   * @param {string} [code] - stable machine-readable code.
   * @param {Record<string, unknown>} [details] - structured diagnostics.
   */
  constructor(message, code = 'TEAM_ERROR', details) {
    super(message)
    this.name = 'TeamError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

/**
 * Throw a TeamError.
 * @param {string} message - human-readable failure.
 * @param {string} code - stable machine-readable code.
 * @param {Record<string, unknown>} [details] - structured diagnostics.
 * @returns {never}
 */
export function fail(message, code, details) {
  throw new TeamError(message, code, details)
}
