#!/usr/bin/env node
/**
 * Offline evaluation summary for DSH Session logs.
 *
 * Usage:
 *   node scripts/eval-summary.mjs <session.jsonl|session.jsonl.zstd|session-dir>...
 *
 * Reads root Session logs, summarizes software-team evidence with
 * lib/team_metrics.js, and prints JSON with per-run and aggregate metrics.
 * This is a measurement helper, not a benchmark runner; see docs/EVALUATION.md.
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { pathToFileURL } from 'node:url'

import { summarizeTeamEvents } from '../lib/team_metrics.js'

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** @param {Buffer} buffer */
function decompressZstdFrames(buffer) {
  const offsets = []
  for (let index = 0; index <= buffer.length - 4; index += 1) {
    if (buffer[index] === ZSTD_MAGIC[0] && buffer[index + 1] === ZSTD_MAGIC[1]
      && buffer[index + 2] === ZSTD_MAGIC[2] && buffer[index + 3] === ZSTD_MAGIC[3]) offsets.push(index)
  }
  if (offsets.length === 0) return zlib.zstdDecompressSync(buffer).toString('utf8')
  const chunks = []
  for (let index = 0; index < offsets.length; index += 1) {
    const start = offsets[index]
    const end = offsets[index + 1] ?? buffer.length
    try {
      chunks.push(zlib.zstdDecompressSync(buffer.subarray(start, end)).toString('utf8'))
    } catch {
      // A single trailing frame may include bytes beyond the next detected magic.
    }
  }
  return chunks.join('')
}

/** @param {string} input */
function resolveLogFile(input) {
  const resolved = path.resolve(input)
  if (!fs.statSync(resolved).isDirectory()) return resolved
  for (const name of ['session.v4.jsonl.zstd', 'session.jsonl.zstd', 'session.jsonl']) {
    const candidate = path.join(resolved, name)
    if (fs.existsSync(candidate)) return candidate
  }
  const fallback = fs.readdirSync(resolved).find(name => name.endsWith('.jsonl') || name.endsWith('.jsonl.zstd'))
  if (fallback === undefined) throw new Error(`no session log found in ${resolved}`)
  return path.join(resolved, fallback)
}

/** @param {string} input */
export function readSessionLog(input) {
  const file = resolveLogFile(input)
  const buffer = fs.readFileSync(file)
  const text = file.endsWith('.zstd') ? decompressZstdFrames(buffer) : buffer.toString('utf8')
  const entries = []
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    try {
      entries.push(JSON.parse(line))
    } catch {
      // Ignore a malformed/truncated trailing line instead of aborting the report.
    }
  }
  const header = entries.find(entry => entry.type === 'session') ?? {}
  const events = entries.filter(entry => typeof entry.type === 'string' && entry.type !== 'session')
  return { file, header, events }
}

/** @param {ReturnType<typeof summarizeTeamEvents>} metrics */
export function runSucceeded(metrics) {
  return metrics.merges.authorized > 0
    && metrics.verifications.latest?.passed === true
    && metrics.reviews.latest?.verdict === 'pass'
}

/** @param {string[]} inputs */
function main(inputs) {
  if (inputs.length === 0) {
    process.stderr.write('Usage: node scripts/eval-summary.mjs <session-log-or-dir>...\n')
    process.exitCode = 2
    return
  }
  const runs = []
  for (const input of inputs) {
    try {
      const { file, header, events } = readSessionLog(input)
      const metrics = summarizeTeamEvents(events)
      runs.push({
        file,
        sessionId: header.id,
        cwd: header.cwd,
        createdAt: header.createdAt,
        success: runSucceeded(metrics),
        ...metrics,
      })
    } catch (error) {
      runs.push({ file: path.resolve(input), error: error instanceof Error ? error.message : String(error) })
    }
  }
  const valid = runs.filter(run => run.error === undefined)
  const succeeded = valid.filter(run => run.success).length
  const total = (list, pick) => list.reduce((sum, run) => sum + (Number.isFinite(pick(run)) ? pick(run) : 0), 0)
  const aggregate = {
    runs: valid.length,
    failedToRead: runs.length - valid.length,
    successfulRuns: succeeded,
    successRate: valid.length === 0 ? null : succeeded / valid.length,
    totalRootAssistantTokens: total(valid, run => run.rootAssistantTokens),
    totalDurationMs: total(valid, run => run.durationMs ?? 0),
    totalVerificationAttempts: total(valid, run => run.verifications.attempts),
    totalReviewAttempts: total(valid, run => run.reviews.attempts),
    totalMergeAuthorizations: total(valid, run => run.merges.authorized),
    totalHumanApprovals: total(valid, run => run.merges.humanApproved),
    totalToolErrors: total(valid, run => run.toolErrors.total),
    reworkTasks: total(valid, run => Math.max(0, run.tasks.total - run.tasks.completed)),
  }
  process.stdout.write(`${JSON.stringify({ schemaVersion: 1, runs, aggregate }, null, 2)}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
}
