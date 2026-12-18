/**
 * Pure reviewer inspection audit helpers.
 *
 * The reviewer's tool-call events are recorded with their arguments. When the
 * cumulative diff contains existing changed files, at least one `read` call
 * must target one of those files; otherwise the review is rejected. Paths are
 * normalized against the workspace root and matched case-insensitively on
 * Windows.
 */

import path from 'node:path'

import { isPlainObject } from './schema.js'

const READ_PATH_KEYS = Object.freeze(['file_path', 'filePath', 'path', 'file'])

/**
 * @param {any} call
 * @returns {Record<string, any> | undefined}
 */
function argumentsOf(call) {
  if (isPlainObject(call?.args)) return call.args
  if (isPlainObject(call?.arguments)) return call.arguments
  const raw = typeof call?.args === 'string' ? call.args : call?.arguments
  if (typeof raw !== 'string') return undefined
  try {
    const parsed = JSON.parse(raw)
    return isPlainObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Extract raw path strings from a `read` tool call's arguments. DSH's native
 * read tool uses `file_path`; aliases are accepted for other read tools.
 * @param {Record<string, any>} args
 * @returns {string[]}
 */
export function readPathsFromArguments(args) {
  if (!isPlainObject(args)) return []
  /** @type {string[]} */
  const paths = []
  for (const key of READ_PATH_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value.length > 0) paths.push(value)
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === 'string' && item.length > 0) paths.push(item)
    }
  }
  return paths
}

/**
 * Resolve one read target to a workspace-relative POSIX path. Returns
 * `undefined` for targets outside the workspace or malformed arguments.
 * @param {string} workspaceRoot
 * @param {unknown} rawPath
 * @param {NodeJS.Platform} [platform]
 * @returns {string | undefined}
 */
export function normalizeWorkspacePath(workspaceRoot, rawPath, platform = process.platform) {
  if (typeof workspaceRoot !== 'string' || workspaceRoot.length === 0) return undefined
  if (typeof rawPath !== 'string' || rawPath.length === 0) return undefined
  const impl = platform === 'win32' ? path.win32 : path.posix
  let root
  let resolved
  try {
    root = impl.resolve(workspaceRoot)
    resolved = impl.resolve(root, rawPath)
  } catch {
    return undefined
  }
  let relative = impl.relative(root, resolved)
  if (relative.length === 0) return undefined
  if (impl.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${impl.sep}`)) return undefined
  if (platform === 'win32') relative = relative.replace(/\\/g, '/')
  relative = relative.replace(/^\.\//, '')
  return relative.length > 0 ? relative : undefined
}

/** @param {unknown} value @param {NodeJS.Platform} platform */
function pathKey(value, platform) {
  const normalized = String(value).replace(/^\.\//, '')
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

/**
 * Collect normalized in-workspace read targets from recorded reviewer tool calls.
 * @param {readonly any[]} toolCalls
 * @param {string} workspaceRoot
 * @param {NodeJS.Platform} [platform]
 */
export function readTargetsFromToolCalls(toolCalls, workspaceRoot, platform = process.platform) {
  /** @type {string[]} */
  const targets = []
  if (!Array.isArray(toolCalls)) return targets
  for (const call of toolCalls) {
    if (call?.name !== 'read') continue
    if (call?.isError === true || call?.result?.isError === true) continue
    const args = argumentsOf(call)
    if (args === undefined) continue
    for (const rawPath of readPathsFromArguments(args)) {
      const normalized = normalizeWorkspacePath(workspaceRoot, rawPath, platform)
      if (normalized !== undefined) targets.push(normalized)
    }
  }
  return [...new Set(targets)]
}

/**
 * Audit whether the reviewer read at least one existing changed file.
 * @param {object} request
 * @param {readonly any[]} request.toolCalls - recorded `{ name, args | arguments }` calls.
 * @param {readonly string[]} request.existingChangedFiles - workspace-relative changed paths that still exist in the current tree.
 * @param {string} request.workspaceRoot
 * @param {NodeJS.Platform} [request.platform]
 */
export function auditReadCoverage({ toolCalls, existingChangedFiles, workspaceRoot, platform = process.platform }) {
  const existing = Array.isArray(existingChangedFiles)
    ? existingChangedFiles.filter(file => typeof file === 'string' && file.length > 0)
    : []
  /** @type {Map<string, string>} */
  const byKey = new Map()
  for (const file of existing) {
    const key = pathKey(platform === 'win32' ? file.replace(/\\/g, '/') : file, platform)
    if (!byKey.has(key)) byKey.set(key, file)
  }
  const readTargets = readTargetsFromToolCalls(toolCalls, workspaceRoot, platform)
  /** @type {Set<string>} */
  const hit = new Set()
  for (const target of readTargets) {
    const canonical = byKey.get(pathKey(target, platform))
    if (canonical !== undefined) hit.add(canonical)
  }
  const inspectedFiles = existing.filter(file => hit.has(file))
  const successfulInspection = Array.isArray(toolCalls) && toolCalls.some(call => (
    ['read', 'glob', 'grep'].includes(call?.name)
    && call?.isError !== true
    && call?.result?.isError !== true
  ))
  return {
    readTargets,
    inspectedFiles,
    existingChangedFiles: existing,
    requiresChangedFileRead: existing.length > 0,
    covered: existing.length === 0 ? true : inspectedFiles.length > 0,
    successfulInspection,
  }
}

export default auditReadCoverage
