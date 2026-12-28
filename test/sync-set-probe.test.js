// Regression test: reasoning models used to fail the sync probe because the
// tiny max_tokens cap was spent on hidden reasoning and content came back empty.
import test from 'node:test'
import assert from 'node:assert/strict'
import { probeModel } from '../src/core/sync-set.js'

function withFetch(handler, fn) {
  const original = globalThis.fetch
  globalThis.fetch = handler
  return Promise.resolve(fn()).finally(() => { globalThis.fetch = original })
}

const candidate = { provider: 'nvidia', model: 'poolside/laguna-xs-2.1', url: 'https://example.invalid/v1/chat/completions' }

test('probeModel accepts a reasoning model whose visible content is empty within the budget', async () => {
  const calls = []
  await withFetch(async (_url, opts) => {
    calls.push(JSON.parse(opts.body))
    const isTool = Array.isArray(JSON.parse(opts.body).tools)
    const body = isTool
      ? { choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'echo', arguments: '{"text":"OK"}' } }] } }] }
      : { choices: [{ finish_reason: 'length', message: { content: null, reasoning: 'The user asks for OK...' } }] }
    return { ok: true, status: 200, text: async () => JSON.stringify(body) }
  }, async () => {
    const result = await probeModel(candidate, 'test-key')
    assert.equal(result.ok, true, JSON.stringify(result))
  })
  assert.ok(calls[0].max_tokens >= 512, 'plain probe must allow room for reasoning')
  assert.ok(calls[1].max_tokens >= 512, 'tool probe must allow room for reasoning')
})

test('probeModel still rejects a plain response that is not OK', async () => {
  await withFetch(async (_url, opts) => {
    const isTool = Array.isArray(JSON.parse(opts.body).tools)
    const body = isTool
      ? { choices: [{ message: { content: null, tool_calls: [] } }] }
      : { choices: [{ finish_reason: 'stop', message: { content: 'hello there' } }] }
    return { ok: true, status: 200, text: async () => JSON.stringify(body) }
  }, async () => {
    const result = await probeModel(candidate, 'test-key')
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'plain_not_ok')
  })
})
