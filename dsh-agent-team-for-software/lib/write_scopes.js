/**
 * Workspace-relative write-scope matching and file-tool path extraction.
 *
 * Scopes are glob patterns relative to the Team Lead workspace. `*` matches
 * within one path segment, `**` matches zero or more segments, and `?` matches
 * one non-slash character. A literal scope also owns paths below it as a
 * directory (`src` covers `src/a.js`). Empty scopes allow no file writes.
 *
 * The tool guard enforces scopes on write/edit/apply_patch before execution.
 * Shell tools cannot be path-scoped here; dispatch_task audits the actual
 * baseline-to-post-task changed files and rejects out-of-scope changes.
 */

import fs from 'node:fs'
import path from 'node:path'

import { TeamError } from './errors.js'
import { normalizeWorkspacePath } from './review_audit.js'
import { isPlainObject } from './schema.js'

export const MAX_WRITE_SCOPES = 32
export const MAX_WRITE_SCOPE_CHARS = 240
export const DEFAULT_IMPLEMENTER_WRITE_SCOPES = Object.freeze(['**'])
export const DEFAULT_TESTER_WRITE_SCOPES = Object.freeze([
  'test/**',
  'tests/**',
  '**/*.test.*',
  '**/*.spec.*',
  '**/__tests__/**',
])
export const FILE_MUTATING_TOOLS = Object.freeze(['write', 'edit', 'apply_patch'])

/** @param {string} message @param {Record<string, unknown>} [details] */
function invalidScopes(message, details = {}) {
  return new TeamError(`Invalid writeScopes: ${message}`, 'TEAM_WRITE_SCOPES_INVALID', details)
}

/** @param {unknown} raw */
function normalizeScopePattern(raw) {
  if (typeof raw !== 'string') throw invalidScopes('each scope must be a string')
  if (raw.length > MAX_WRITE_SCOPE_CHARS) {
    throw invalidScopes(`a scope is ${raw.length} characters; maximum is ${MAX_WRITE_SCOPE_CHARS}`)
  }
  if (/[\0\r\n]/.test(raw)) throw invalidScopes('scope contains a control character')
  let pattern = raw.trim().replace(/\\/g, '/')
  if (pattern.length === 0) throw invalidScopes('scope must not be empty')
  if (pattern.startsWith('/') || pattern.startsWith('//') || /^[A-Za-z]:/.test(pattern)) {
    throw invalidScopes(`scope "${raw}" must be workspace-relative, not absolute`)
  }
  while (pattern.startsWith('./')) pattern = pattern.slice(2)
  pattern = pattern.replace(/\/+/g, '/')
  if (pattern.split('/').some(segment => segment === '..')) {
    throw invalidScopes(`scope "${raw}" must not contain a ".." segment`)
  }
  if (pattern === '.' || pattern.length === 0) throw invalidScopes('scope must name a workspace path pattern')
  if (pattern.endsWith('/')) pattern += '**'
  return pattern
}

/**
 * Validate and normalize an explicit writeScopes array. An explicit empty
 * array means "no file writes"; undefined means the caller should apply the
 * role default.
 * @param {unknown} raw
 */
export function normalizeWriteScopes(raw) {
  if (!Array.isArray(raw)) throw invalidScopes('writeScopes must be an array of workspace-relative glob patterns')
  if (raw.length > MAX_WRITE_SCOPES) {
    throw invalidScopes(`writeScopes has ${raw.length} entries; maximum is ${MAX_WRITE_SCOPES}`)
  }
  const scopes = []
  for (const item of raw) {
    const pattern = normalizeScopePattern(item)
    if (!scopes.includes(pattern)) scopes.push(pattern)
  }
  return scopes
}

/** @param {string} roleId */
export function defaultWriteScopesFor(roleId) {
  return roleId === 'tester' ? [...DEFAULT_TESTER_WRITE_SCOPES] : [...DEFAULT_IMPLEMENTER_WRITE_SCOPES]
}

/** @param {string[]} scopes */
export function scopesAllowEverything(scopes) {
  return Array.isArray(scopes) && scopes.includes('**')
}

/** @param {string} pattern */
function globToRegExp(pattern) {
  let out = '^'
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        index += 1
        if (pattern[index + 1] === '/') {
          index += 1
          out += '(?:.*/)?'
        } else {
          out += '.*'
        }
      } else {
        out += '[^/]*'
      }
    } else if (char === '?') {
      out += '[^/]'
    } else {
      out += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`${out}$`)
}

/** @param {string} value @param {NodeJS.Platform} platform */
function comparable(value, platform) {
  const normalized = String(value).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/')
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** @param {string} base @param {string} target @param {NodeJS.Platform} platform */
function isWithin(base, target, platform) {
  const impl = platform === 'win32' ? path.win32 : path.posix
  const left = platform === 'win32' ? base.toLowerCase() : base
  const right = platform === 'win32' ? target.toLowerCase() : target
  const relative = impl.relative(left, right)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${impl.sep}`) && !impl.isAbsolute(relative))
}

/**
 * Canonicalize a target by following the nearest existing ancestor and
 * appending the not-yet-existing suffix. This catches symlink/junction
 * ancestors even when the final file does not exist yet.
 * @param {string} target
 */
function canonicalizeWithSuffix(target) {
  let existing = target
  const suffix = []
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing)
    if (parent === existing) break
    suffix.unshift(path.basename(existing))
    existing = parent
  }
  const canonicalExisting = fs.realpathSync.native(existing)
  return suffix.length > 0 ? path.join(canonicalExisting, ...suffix) : canonicalExisting
}

/**
 * Reject write targets that escape the workspace through a symlink or
 * junction. Lexical containment alone is insufficient: a link inside the
 * workspace can point to an outside directory, and a broken link can still be
 * followed when a new file is created. Every existing link component is
 * resolved, as is the nearest existing ancestor of the final target.
 * @param {string} workspaceRoot
 * @param {string} relativePath - normalized workspace-relative POSIX path
 * @param {NodeJS.Platform} [platform]
 */
export function assertWritePathContained(workspaceRoot, relativePath, platform = process.platform) {
  const root = path.resolve(workspaceRoot)
  let canonicalRoot
  try {
    canonicalRoot = fs.realpathSync.native(root)
  } catch {
    canonicalRoot = root
  }
  const candidate = path.resolve(root, relativePath)
  if (!isWithin(root, candidate, platform)) {
    throw new TeamError(
      `Write target "${relativePath}" is outside the Team Lead workspace "${root}".`,
      'TEAM_WRITE_SCOPE_OUTSIDE_WORKSPACE',
      { path: relativePath, workspaceRoot: root },
    )
  }
  // Walk every existing path component and resolve links explicitly; this
  // also catches broken symlinks, which existsSync() would report as absent.
  let current = root
  for (const segment of String(relativePath).split('/')) {
    if (segment.length === 0 || segment === '.') continue
    current = path.join(current, segment)
    let stat
    try {
      stat = fs.lstatSync(current)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue
      throw new TeamError(
        `Write target "${relativePath}" could not be checked for symlink escapes: ${error instanceof Error ? error.message : String(error)}`,
        'TEAM_WRITE_SCOPE_UNVERIFIABLE',
        { path: relativePath, workspaceRoot: root },
      )
    }
    if (stat.isSymbolicLink()) {
      let linkTarget
      try {
        linkTarget = fs.readlinkSync(current)
      } catch (error) {
        throw new TeamError(
          `Write target "${relativePath}" traverses a symlink that could not be read: ${error instanceof Error ? error.message : String(error)}`,
          'TEAM_WRITE_SCOPE_UNVERIFIABLE',
          { path: relativePath, workspaceRoot: root },
        )
      }
      const resolvedLink = path.resolve(path.dirname(current), linkTarget)
      let canonicalLink
      try {
        canonicalLink = canonicalizeWithSuffix(resolvedLink)
      } catch (error) {
        throw new TeamError(
          `Write target "${relativePath}" traverses a symlink whose target could not be resolved: ${error instanceof Error ? error.message : String(error)}`,
          'TEAM_WRITE_SCOPE_UNVERIFIABLE',
          { path: relativePath, workspaceRoot: root },
        )
      }
      if (!isWithin(canonicalRoot, canonicalLink, platform)) {
        throw new TeamError(
          `Write target "${relativePath}" escapes the Team Lead workspace "${root}" through a symlink or junction.`,
          'TEAM_WRITE_SCOPE_OUTSIDE_WORKSPACE',
          { path: relativePath, workspaceRoot: root, linkTarget: linkTarget.slice(0, 500) },
        )
      }
    }
  }
  let canonicalCandidate
  try {
    canonicalCandidate = canonicalizeWithSuffix(candidate)
  } catch (error) {
    throw new TeamError(
      `Write target "${relativePath}" could not be resolved inside the workspace: ${error instanceof Error ? error.message : String(error)}`,
      'TEAM_WRITE_SCOPE_UNVERIFIABLE',
      { path: relativePath, workspaceRoot: root },
    )
  }
  if (!isWithin(canonicalRoot, canonicalCandidate, platform)) {
    throw new TeamError(
      `Write target "${relativePath}" resolves outside the Team Lead workspace "${root}" through a symlink or junction.`,
      'TEAM_WRITE_SCOPE_OUTSIDE_WORKSPACE',
      { path: relativePath, workspaceRoot: root },
    )
  }
  return relativePath
}

/**
 * @param {string} relativePath - workspace-relative path using either slash style.
 * @param {string} scope - normalized write scope.
 * @param {NodeJS.Platform} [platform]
 */
export function matchesWriteScope(relativePath, scope, platform = process.platform) {
  const pathKey = comparable(relativePath, platform)
  const rawScope = comparable(scope, platform)
  const scopeKey = rawScope.endsWith('/') ? `${rawScope}**` : rawScope
  if (pathKey.length === 0 || scopeKey.length === 0) return false
  if (!/[*?]/.test(scopeKey)) return pathKey === scopeKey || pathKey.startsWith(`${scopeKey}/`)
  return globToRegExp(scopeKey).test(pathKey)
}

/**
 * @param {string} relativePath
 * @param {readonly string[]} scopes
 * @param {NodeJS.Platform} [platform]
 */
export function matchesAnyWriteScope(relativePath, scopes, platform = process.platform) {
  if (!Array.isArray(scopes)) return false
  return scopes.some(scope => typeof scope === 'string' && matchesWriteScope(relativePath, scope, platform))
}

/**
 * Conservative static analysis for parallel writers. Returns true only when
 * every scope pattern in `left` is provably disjoint from every pattern in
 * `right`. Empty scopes write nothing and are disjoint from everything. Any
 * pattern with a wildcard before the end of its first complete segment, or
 * with an unknown segment below a common literal prefix, is treated as
 * potentially overlapping.
 * @param {string[]} left
 * @param {string[]} right
 * @param {NodeJS.Platform} [platform]
 */
export function writeScopesCanRunInParallel(left, right, platform = process.platform) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false
  if (left.length === 0 || right.length === 0) return true
  const describeAll = scopes => scopes.map(scope => {
    const normalized = comparable(scope, platform)
    const segments = normalized.split('/').filter(segment => segment.length > 0)
    const complete = []
    let literal = true
    for (const segment of segments) {
      if (segment.includes('*') || segment.includes('?')) {
        literal = false
        break
      }
      complete.push(segment)
    }
    return { literal, complete }
  })
  const a = describeAll(left)
  const b = describeAll(right)
  const isPrefix = (prefix, whole) => prefix.length <= whole.length && prefix.every((segment, index) => segment === whole[index])
  const pairDisjoint = (x, y) => {
    if (x.complete.length === 0 || y.complete.length === 0) return false
    // Both literal: disjoint unless one path is the other or an ancestor.
    // Literal vs glob: overlap when the literal lies under the glob's known
    // prefix (it may match) or the literal is an ancestor directory of the
    // glob's known prefix (literal directory ownership covers it).
    // Glob vs glob: disjoint only if neither known prefix is a prefix of the
    // other; a wildcard segment and everything after it stay unknown.
    return !isPrefix(x.complete, y.complete) && !isPrefix(y.complete, x.complete)
  }
  return a.every(x => b.every(y => pairDisjoint(x, y)))
}

/**
 * Extract every workspace-relative path a write/edit/apply_patch call would
 * mutate. Throws TEAM_WRITE_SCOPE_OUTSIDE_WORKSPACE for absolute/relative
 * paths escaping the workspace and TEAM_WRITE_SCOPE_UNVERIFIABLE for malformed
 * arguments or unsupported patch syntax.
 * @param {string} toolName
 * @param {unknown} rawArgs
 * @param {string} workspaceRoot
 */
export function writePathsFromToolCall(toolName, rawArgs, workspaceRoot) {
  let args = rawArgs
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args)
    } catch {
      throw new TeamError(`Cannot verify ${toolName} arguments: they are not valid JSON.`, 'TEAM_WRITE_SCOPE_UNVERIFIABLE', { tool: toolName })
    }
  }
  if (!isPlainObject(args)) {
    throw new TeamError(`Cannot verify ${toolName} arguments: expected an argument object.`, 'TEAM_WRITE_SCOPE_UNVERIFIABLE', { tool: toolName })
  }
  /** @type {string[]} */
  const rawPaths = []
  if (toolName === 'write' || toolName === 'edit') {
    for (const key of ['file_path', 'filePath', 'path']) {
      const value = args[key]
      if (typeof value === 'string' && value.trim().length > 0) rawPaths.push(value)
    }
    if (rawPaths.length === 0) {
      throw new TeamError(`Cannot verify ${toolName} write scope: no file path was found in its arguments.`, 'TEAM_WRITE_SCOPE_UNVERIFIABLE', { tool: toolName })
    }
  } else if (toolName === 'apply_patch') {
    const input = typeof args.input === 'string' ? args.input : (typeof args.patch === 'string' ? args.patch : undefined)
    if (input === undefined) {
      throw new TeamError('Cannot verify apply_patch write scope: no patch text was found in its arguments.', 'TEAM_WRITE_SCOPE_UNVERIFIABLE', { tool: toolName })
    }
    const header = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/gm
    for (const match of input.matchAll(header)) rawPaths.push(match[1])
    if (rawPaths.length === 0) {
      throw new TeamError('Cannot verify apply_patch write scope: the patch contains no file headers.', 'TEAM_WRITE_SCOPE_UNVERIFIABLE', { tool: toolName })
    }
  } else {
    return []
  }
  const paths = []
  for (const rawPath of rawPaths) {
    const normalized = normalizeWorkspacePath(workspaceRoot, rawPath)
    if (normalized === undefined) {
      throw new TeamError(
        `Write target "${rawPath}" from ${toolName} is outside the Team Lead workspace "${workspaceRoot}" or invalid.`,
        'TEAM_WRITE_SCOPE_OUTSIDE_WORKSPACE',
        { tool: toolName, path: rawPath, workspaceRoot },
      )
    }
    assertWritePathContained(workspaceRoot, normalized)
    if (!paths.includes(normalized)) paths.push(normalized)
  }
  return paths
}

/**
 * Pure guard helper for one member file-tool call. Returns undefined when
 * allowed, otherwise a denial descriptor for guardDenial().
 * @param {{ toolName: string, args: unknown, workspaceRoot: string, scopes: readonly string[], platform?: NodeJS.Platform }} request
 */
export function writeScopeToolViolation({ toolName, args, workspaceRoot, scopes, platform = process.platform }) {
  if (!FILE_MUTATING_TOOLS.includes(toolName)) return undefined
  let paths
  try {
    paths = writePathsFromToolCall(toolName, args, workspaceRoot)
  } catch (error) {
    if (error?.code === 'TEAM_WRITE_SCOPE_OUTSIDE_WORKSPACE') {
      return { code: 'TEAM_WRITE_SCOPE_DENIED', reason: error.message, paths: [String(error.details?.path ?? '')] }
    }
    return { code: 'TEAM_WRITE_SCOPE_UNVERIFIABLE', reason: error instanceof Error ? error.message : String(error), paths: [] }
  }
  const outside = paths.filter(path => !matchesAnyWriteScope(path, scopes, platform))
  if (outside.length > 0) {
    return {
      code: 'TEAM_WRITE_SCOPE_DENIED',
      reason: `Write tool "${toolName}" targets path(s) outside this task's writeScopes: ${outside.join(', ')}. Allowed scopes: ${scopes.length === 0 ? '(none)' : scopes.join(', ')}. Ask the Team Lead to adjust writeScopes or use a new task.`,
      paths: outside,
    }
  }
  return undefined
}

/**
 * Actual changed files (workspace-relative POSIX paths) that fall outside the
 * declared scopes. Empty scopes reject every changed file.
 * @param {readonly string[]} changedFiles
 * @param {readonly string[]} scopes
 * @param {NodeJS.Platform} [platform]
 */
export function outOfScopeChangedFiles(changedFiles, scopes, platform = process.platform) {
  if (!Array.isArray(changedFiles)) return []
  return changedFiles.filter(file => !matchesAnyWriteScope(file, scopes, platform))
}

export default {
  DEFAULT_IMPLEMENTER_WRITE_SCOPES,
  DEFAULT_TESTER_WRITE_SCOPES,
  FILE_MUTATING_TOOLS,
  MAX_WRITE_SCOPES,
  MAX_WRITE_SCOPE_CHARS,
  defaultWriteScopesFor,
  matchesAnyWriteScope,
  matchesWriteScope,
  normalizeWriteScopes,
  outOfScopeChangedFiles,
  scopesAllowEverything,
  writePathsFromToolCall,
  writeScopeToolViolation,
}
