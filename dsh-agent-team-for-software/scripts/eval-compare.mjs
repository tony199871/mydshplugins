#!/usr/bin/env node
/**
 * Compare single-Agent and team arms from a benchmark manifest.
 *
 * Usage:
 *   node scripts/eval-compare.mjs --manifest <benchmark.json> [--out <result.json>]
 *
 * Manifest:
 * {
 *   "name": "micro-benchmark",
 *   "tasks": [
 *     {
 *       "id": "task-1",
 *       "single": ["logs/single-1a.jsonl", {"log": "logs/single-1b.jsonl", "success": true, "tokens": 12000}],
 *       "team": ["logs/team-1a.jsonl", "logs/team-1b.jsonl"]
 *     }
 *   ]
 * }
 *
 * A string entry reads a Session log and derives `success` from team evidence
 * (merge authorized + latest verification passed + latest review pass) and
 * tokens from root assistant usage. An object entry may override `success`
 * (for example an externally judged single-Agent run), `tokens` (use the team
 * ledger's tokensSpent), `durationMs`, `humanApprovals`, and `rework`.
 */

import fs from 'node:fs'
import path from 'node:path'

import { summarizeTeamEvents } from '../lib/team_metrics.js'
import { readSessionLog, runSucceeded } from './eval-summary.mjs'

function parseArgs(argv) {
  const result = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--manifest' || arg === '--out') {
      result[arg.slice(2)] = argv[index + 1]
      index += 1
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  if (typeof result.manifest !== 'string' || result.manifest.length === 0) {
    throw new Error('Usage: node scripts/eval-compare.mjs --manifest <benchmark.json> [--out <result.json>]')
  }
  return result
}

/**
 * @param {string} baseDir
 * @param {string | { log?: string, success?: boolean, tokens?: number, durationMs?: number, humanApprovals?: number, rework?: number }} entry
 */
function summarizeEntry(baseDir, entry) {
  const descriptor = typeof entry === 'string' ? { log: entry } : entry
  let metrics = summarizeTeamEvents([])
  if (typeof descriptor.log === 'string') {
    const { events } = readSessionLog(path.resolve(baseDir, descriptor.log))
    metrics = summarizeTeamEvents(events)
  }
  const success = typeof descriptor.success === 'boolean' ? descriptor.success : runSucceeded(metrics)
  const tokens = Number.isFinite(descriptor.tokens) ? descriptor.tokens : metrics.rootAssistantTokens
  const durationMs = Number.isFinite(descriptor.durationMs) ? descriptor.durationMs : (metrics.durationMs ?? 0)
  const humanApprovals = Number.isFinite(descriptor.humanApprovals) ? descriptor.humanApprovals : metrics.merges.humanApproved
  const rework = Number.isFinite(descriptor.rework)
    ? descriptor.rework
    : Math.max(0, metrics.verifications.attempts + metrics.reviews.attempts - 2 * (success ? 1 : 0))
  return {
    file: typeof descriptor.log === 'string' ? descriptor.log : null,
    success,
    tokens,
    durationMs,
    humanApprovals,
    rework,
    verificationAttempts: metrics.verifications.attempts,
    reviewAttempts: metrics.reviews.attempts,
    toolErrors: metrics.toolErrors.total,
  }
}

/** @param {any[]} tasks @param {'single'|'team'} arm @param {string} baseDir */
function summarizeArm(tasks, arm, baseDir) {
  /** @type {any[]} */
  const perTask = []
  let trials = 0
  let successes = 0
  let totalTokens = 0
  let totalDurationMs = 0
  let totalHumanApprovals = 0
  let totalRework = 0
  let totalVerificationAttempts = 0
  let totalReviewAttempts = 0
  let totalToolErrors = 0
  let minK = Infinity
  for (const task of tasks) {
    const entries = Array.isArray(task[arm]) ? task[arm] : []
    if (entries.length === 0) {
      perTask.push({ id: task.id, trials: 0, successes: 0, passAt1: null, passAtK: null })
      continue
    }
    const runs = entries.map(entry => summarizeEntry(baseDir, entry))
    const taskSuccesses = runs.filter(run => run.success).length
    const k = runs.length
    minK = Math.min(minK, k)
    trials += k
    successes += taskSuccesses
    totalTokens += runs.reduce((sum, run) => sum + run.tokens, 0)
    totalDurationMs += runs.reduce((sum, run) => sum + run.durationMs, 0)
    totalHumanApprovals += runs.reduce((sum, run) => sum + run.humanApprovals, 0)
    totalRework += runs.reduce((sum, run) => sum + run.rework, 0)
    totalVerificationAttempts += runs.reduce((sum, run) => sum + run.verificationAttempts, 0)
    totalReviewAttempts += runs.reduce((sum, run) => sum + run.reviewAttempts, 0)
    totalToolErrors += runs.reduce((sum, run) => sum + run.toolErrors, 0)
    perTask.push({
      id: task.id,
      trials: k,
      successes: taskSuccesses,
      passAt1: taskSuccesses / k,
      passAtK: taskSuccesses === k ? 1 : 0,
    })
  }
  const evaluatedTasks = perTask.filter(task => task.trials > 0)
  return {
    arm,
    tasks: evaluatedTasks.length,
    trials,
    successes,
    passAt1: trials > 0 ? successes / trials : null,
    passAtK: evaluatedTasks.length > 0 ? evaluatedTasks.reduce((sum, task) => sum + task.passAtK, 0) / evaluatedTasks.length : null,
    k: Number.isFinite(minK) ? minK : 0,
    totalTokens,
    tokensPerSuccess: successes > 0 ? totalTokens / successes : null,
    totalDurationMs,
    averageDurationMs: trials > 0 ? totalDurationMs / trials : null,
    humanApprovals: totalHumanApprovals,
    rework: totalRework,
    verificationAttempts: totalVerificationAttempts,
    reviewAttempts: totalReviewAttempts,
    toolErrors: totalToolErrors,
    perTask,
  }
}

function delta(team, single) {
  const subtract = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? a - b : null)
  return {
    passAt1: subtract(team.passAt1, single.passAt1),
    passAtK: subtract(team.passAtK, single.passAtK),
    totalTokens: subtract(team.totalTokens, single.totalTokens),
    tokensPerSuccess: subtract(team.tokensPerSuccess, single.tokensPerSuccess),
    totalDurationMs: subtract(team.totalDurationMs, single.totalDurationMs),
    averageDurationMs: subtract(team.averageDurationMs, single.averageDurationMs),
    humanApprovals: subtract(team.humanApprovals, single.humanApprovals),
    rework: subtract(team.rework, single.rework),
    toolErrors: subtract(team.toolErrors, single.toolErrors),
  }
}

function main(argv) {
  const args = parseArgs(argv)
  const manifestPath = path.resolve(args.manifest)
  const baseDir = path.dirname(manifestPath)
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  if (!Array.isArray(manifest.tasks) || manifest.tasks.length === 0) {
    throw new Error('manifest.tasks must be a non-empty array')
  }
  for (const task of manifest.tasks) {
    if (typeof task?.id !== 'string' || task.id.length === 0) throw new Error('each manifest task needs a non-empty id')
  }
  const single = summarizeArm(manifest.tasks, 'single', baseDir)
  const team = summarizeArm(manifest.tasks, 'team', baseDir)
  const output = {
    schemaVersion: 1,
    name: typeof manifest.name === 'string' ? manifest.name : path.basename(manifestPath),
    generatedAt: new Date().toISOString(),
    note: 'Tokens are the supplied entry.tokens or root-assistant usage in the exported log; for full team cost pass root-assistant usage plus the durable ledger tokensSpent explicitly. passAtK uses all k trials of each task for that arm (k = min trials per arm).',
    single,
    team,
    delta: delta(team, single),
  }
  const text = `${JSON.stringify(output, null, 2)}\n`
  if (typeof args.out === 'string' && args.out.length > 0) {
    fs.writeFileSync(path.resolve(args.out), text, 'utf8')
  } else {
    process.stdout.write(text)
  }
}

try {
  main(process.argv.slice(2))
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 2
}
