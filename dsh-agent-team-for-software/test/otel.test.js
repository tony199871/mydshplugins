import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { createOtelEmitter, otlpTraceUrl } from '../lib/otel.js'

test('otlpTraceUrl appends /v1/traces once and preserves an explicit trace path', () => {
  assert.equal(otlpTraceUrl('http://127.0.0.1:4318'), 'http://127.0.0.1:4318/v1/traces')
  assert.equal(otlpTraceUrl('http://127.0.0.1:4318/'), 'http://127.0.0.1:4318/v1/traces')
  assert.equal(otlpTraceUrl('https://collector.example/custom/v1/traces'), 'https://collector.example/custom/v1/traces')
})

test('OTLP emitter posts one span per event with service, attributes, timing, and trace id', async (t) => {
  const requests = []
  const server = http.createServer((request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      requests.push({ url: request.url, method: request.method, contentType: request.headers['content-type'], body: Buffer.concat(chunks).toString('utf8') })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{}')
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const { port } = server.address()
  const emitter = createOtelEmitter({ endpoint: `http://127.0.0.1:${port}`, serviceName: 'team-test', timeoutMs: 2_000 })
  assert.equal(emitter.enabled, true)
  emitter.emit('team.dispatch.accepted', {
    'team.task.id': 'impl-1',
    'team.role': 'implementer',
    'team.shell_enabled': true,
    'team.artifact.bytes': 42,
    'team.write_scopes': ['src/**', 'test/**'],
    'team.optional': undefined,
  }, { startTimeMs: 1_000, endTimeMs: 1_250 })
  emitter.emit('team.review.completed', { 'team.review.verdict': 'pass', 'team.review.findings': 0 })
  await emitter.flush()
  assert.equal(emitter.stats.emitted, 2)
  assert.equal(emitter.stats.sent, 2)
  assert.equal(emitter.stats.failed, 0)
  assert.equal(requests.length, 2)
  for (const request of requests) {
    assert.equal(request.url, '/v1/traces')
    assert.equal(request.method, 'POST')
    assert.equal(request.contentType, 'application/json')
  }
  const first = JSON.parse(requests[0].body)
  const resourceSpan = first.resourceSpans[0]
  assert.equal(resourceSpan.resource.attributes[0].key, 'service.name')
  assert.equal(resourceSpan.resource.attributes[0].value.stringValue, 'team-test')
  const span = resourceSpan.scopeSpans[0].spans[0]
  assert.equal(span.name, 'team.dispatch.accepted')
  assert.equal(span.kind, 1)
  assert.match(span.traceId, /^[0-9a-f]{32}$/)
  assert.match(span.spanId, /^[0-9a-f]{16}$/)
  assert.equal(span.startTimeUnixNano, '1000000000')
  assert.equal(span.endTimeUnixNano, '1250000000')
  assert.equal(span.status.code, 1)
  const attrs = Object.fromEntries(span.attributes.map(item => [item.key, item.value]))
  assert.equal(attrs['team.task.id'].stringValue, 'impl-1')
  assert.equal(attrs['team.role'].stringValue, 'implementer')
  assert.equal(attrs['team.shell_enabled'].boolValue, true)
  assert.equal(attrs['team.artifact.bytes'].intValue, '42')
  assert.equal(attrs['team.write_scopes'].stringValue, '["src/**","test/**"]')
  assert.equal(attrs['team.optional'], undefined, 'undefined attributes are omitted')
  assert.equal(attrs['service.name'].stringValue, 'team-test')
  const second = JSON.parse(requests[1].body).resourceSpans[0].scopeSpans[0].spans[0]
  assert.equal(second.traceId, span.traceId, 'one trace id per Service/emitter')
  assert.notEqual(second.spanId, span.spanId)
  assert.equal(second.status.code, 1)
})

test('OTLP emitter is a no-op when disabled and never throws on endpoint failure', async () => {
  let calls = 0
  const disabled = createOtelEmitter({ endpoint: '', fetchImpl: async () => { calls += 1; return new Response('{}') } })
  assert.equal(disabled.enabled, false)
  disabled.emit('team.test', { a: 1 })
  await disabled.flush()
  assert.equal(calls, 0)
  assert.equal(disabled.stats.emitted, 0)

  const failing = createOtelEmitter({
    endpoint: 'http://127.0.0.1:1',
    timeoutMs: 300,
    fetchImpl: async () => { throw new Error('collector down') },
  })
  failing.emit('team.test', { a: 1 })
  await failing.flush()
  assert.equal(failing.stats.emitted, 1)
  assert.equal(failing.stats.failed, 1)
  assert.match(failing.stats.lastError, /collector down/)
})
