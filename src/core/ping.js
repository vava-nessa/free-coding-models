/**
 * @file ping.js
 * @description HTTP ping infrastructure for model availability and latency measurement.
 *
 * @details
 *   This module provides functions for sending ping requests to model providers,
 *   extracting quota information from response headers, and managing provider
 *   endpoint quota polling with caching.
 *
 *   🎯 Key features:
 *   - Provider-specific request building (handles Replicate, Cloudflare, OpenRouter,
 *     OpenCode Zen mandatory session header)
 *   - Async ping with timeout and abort controller
 *   - Quota extraction from rate limit headers (multiple variants supported)
 *   - Cached provider quota polling with TTL and error backoff
 *   - Cloudflare account-id resolution from env var, stored config or zero-setup
 *     auto-discovery via the /accounts endpoint (see ./cloudflare-account.js)
 *   - Per-provider circuit-breaker on 429 (issue #146): pauses ALL models of a provider
 *     when the provider returns a quota-exhausted response, so the ping loop stops
 *     hammering the user's daily quota while the provider's retry window is active.
 *   - Provider billing notices embedded in a 200 completion (issue #190) are
 *     sniffed via ./provider-error-content.js and reported as 402.
 *
 *   → Functions:
 *   - `getProviderSessionHeaders`: Extra mandatory headers per provider (e.g. OpenCode Zen session id)
 *   - `resolveCloudflareUrl`: Resolve {account_id} placeholders (env > cache > stored config, issue #181)
 *   - `buildChatCompletionPingBody`: Build minimal chat-completion probe payloads with thinking disabled
 *   - `markDisabledThinkingUnsupported`: Cache strict providers that reject the optional thinking control
 *   - `shouldUseDisabledThinkingForProvider`: Decide whether a provider should receive disabled-thinking probes
 *   - `buildPingRequest`: Build provider-specific HTTP request for pinging
 *   - `ping`: Send async ping request with timeout; returns { code, ms, quotaPercent, rateLimits }
 *   - `extractRateLimits`: Read the limits a provider declares in its response headers (issue #217)
 *   - `getHeaderValue`: Helper to extract header value from Headers object or plain object
 *   - `extractQuotaPercent`: Parse rate limit headers to calculate remaining quota percentage
 *   - `fetchProviderQuotaPercent`: Fetch quota for a provider from dedicated endpoint/headers
 *   - `getProviderQuotaPercentCached`: Wrapper for cached provider quota fetching
 *   - `usagePlaceholderForProvider`: Return display token for Usage column based on provider behavior
 *
 *   📦 Dependencies:
 *   - ../src/constants.js: PING_TIMEOUT
 *   - ../src/provider-quota-fetchers.js: _fetchProviderQuotaFromModule (quota fetching with cache)
 *   - ../src/quota-capabilities.js: supportsUsagePercent
 *   - ./provider-cooldown.js: pauseProviderQuota, extractRetryAfterFromResponse (issue #146)
 *   - ./provider-error-content.js: detectProviderErrorContentInPayload (issue #190)
 *
 *   ⚙️ Configuration:
 *   - PING_TIMEOUT: Timeout in ms for ping requests (default: 15000)
 *   - CLOUDFLARE_ACCOUNT_ID: Env var for the Cloudflare Workers AI account id
 *     (fallbacks: stored settings.cloudflareAccountId, then auto-discovery via
 *     the /accounts endpoint, handled in ./cloudflare-account.js)
 *
 *   @see {@link ../src/provider-quota-fetchers.js} Quota fetching implementation
 *   @see {@link ../src/quota-capabilities.js} Quota telemetry + Usage behavior detection
 */

import { randomUUID } from 'node:crypto'
import { PING_TIMEOUT } from './constants.js'
import {
  applyCloudflareAccountId,
  getCloudflareAccountIdSync,
  ensureCloudflareAccountId,
} from './cloudflare-account.js'
import { fetchProviderQuota as _fetchProviderQuotaFromModule, extractQuota as _extractQuotaFromModule, processResponseHeaders as _processResponseHeadersFromModule } from './provider-quota-fetchers.js'
import { supportsUsagePercent } from './quota-capabilities.js'
import { detectProviderErrorContentInPayload, hasProviderErrorContentRules } from './provider-error-content.js'
import {
  extractRetryAfterFromResponse,
  pauseProviderQuota,
} from './provider-cooldown.js'

const DISABLED_THINKING_RETRY_STATUSES = new Set([400, 422])
const disabledThinkingUnsupportedProviders = new Set()

// 📖 resolveCloudflareUrl: Cloudflare's OpenAI-compatible endpoint is account-scoped.
// 📖 We resolve the placeholder from the CLOUDFLARE_ACCOUNT_ID env var, the
// 📖 in-process cache or the stored config settings (issue #181), so provider
// 📖 setup can stay simple. Supports both the `{account_id}` placeholder and
// 📖 the explicit `{$CLOUDFLARE_ACCOUNT_ID}` form used in sources.js.
// 📖 When nothing resolves, the historical 'missing-account-id' segment keeps
// 📖 verdicts stable. Async paths should call ensureCloudflareAccountId() first
// 📖 so zero-setup auto-discovery can populate the cache (see ping()).
export function resolveCloudflareUrl(url, options = {}) {
  return applyCloudflareAccountId(url, getCloudflareAccountIdSync(options))
}

// 📖 buildChatCompletionPingBody: Use the smallest useful chat-completion probe.
// 📖 The explicit thinking toggle prevents reasoning-capable endpoints from spending
// 📖 hidden tokens or adding thinking latency when we only need availability + RTT.
export function buildChatCompletionPingBody(modelId, overrides = {}, options = {}) {
  const body = {
    model: modelId,
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 1,
    thinking: { type: 'disabled' },
    ...overrides,
  }
  if (options.disableThinking === false) delete body.thinking
  return body
}

// 📖 markDisabledThinkingUnsupported: remember strict providers that reject the
// 📖 optional `thinking` field so future pings avoid repeated 400/422 retries.
export function markDisabledThinkingUnsupported(providerKey) {
  if (providerKey) disabledThinkingUnsupportedProviders.add(providerKey)
}

// 📖 shouldUseDisabledThinkingForProvider: central policy for OpenAI-compatible
// 📖 probes, shared by regular pings and router health probes.
export function shouldUseDisabledThinkingForProvider(providerKey) {
  if (providerKey === 'cerebras' || providerKey === 'mistral' || providerKey === 'groq' || providerKey === 'sambanova') return false
  return !disabledThinkingUnsupportedProviders.has(providerKey)
}

// 📖 getProviderSessionHeaders: extra mandatory headers a provider requires beyond
// 📖 the standard Content-Type/Authorization pair, centralised so probes (ping.js),
// 📖 the router daemon and the web dashboard all send identical headers instead of
// 📖 duplicating per-provider knowledge (issue #181).
// 📖 OpenCode Zen rejects every request without an `x-opencode-session` header with
// 📖 HTTP 400 MissingSessionID ("OpenCode's free tier can only be used in OpenCode").
// 📖 The Zen docs describe a stable per-conversation session id, so we generate ONE
// 📖 uuid per process at module load: every request this process sends shares the
// 📖 same identity, mirroring how the real OpenCode client behaves and keeping the
// 📖 value stable across repeated probes.
const OPENCODE_ZEN_SESSION_ID = randomUUID()

export function getProviderSessionHeaders(providerKey) {
  if (providerKey === 'opencode-zen') {
    return { 'x-opencode-session': OPENCODE_ZEN_SESSION_ID }
  }
  return {}
}

// 📖 buildPingRequest: Build provider-specific ping request.
// 📖 Handles Replicate's /v1/predictions format, Cloudflare's account_id in URL,
// 📖 and standard OpenAI-compliant chat completions with provider-specific headers.
export function buildPingRequest(apiKey, modelId, providerKey, url, options = {}) {
  // 📖 ZAI models are stored as "zai/glm-..." in sources.js but the API expects just "glm-..."
  const apiModelId = providerKey === 'zai' ? modelId.replace(/^zai\//, '') : modelId

  if (providerKey === 'replicate') {
    // 📖 Replicate uses /v1/predictions with a different payload than OpenAI chat-completions.
    const replicateHeaders = { 'Content-Type': 'application/json', Prefer: 'wait=4' }
    if (apiKey) replicateHeaders.Authorization = `Token ${apiKey}`
    return {
      url,
      headers: replicateHeaders,
      body: { version: modelId, input: { prompt: 'hi' } },
    }
  }

  if (providerKey === 'cloudflare') {
    // 📖 Cloudflare Workers AI uses OpenAI-compatible payload but needs account_id in URL.
    const headers = { 'Content-Type': 'application/json' }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`
    return {
      url: resolveCloudflareUrl(url),
      headers,
      body: buildChatCompletionPingBody(apiModelId, {}, {
        disableThinking: options.disableThinking ?? shouldUseDisabledThinkingForProvider(providerKey),
      }),
    }
  }

  const headers = { 'Content-Type': 'application/json', ...getProviderSessionHeaders(providerKey) }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  if (providerKey === 'openrouter') {
    // 📖 OpenRouter recommends optional app identification headers.
    headers['HTTP-Referer'] = 'https://github.com/vava-nessa/free-coding-models'
    headers['X-Title'] = 'free-coding-models'
  }
  if (providerKey === 'orcarouter') {
    // 📖 OrcaRouter uses the same app-identification convention as OpenRouter.
    headers['HTTP-Referer'] = 'https://github.com/vava-nessa/free-coding-models'
    headers['X-Title'] = 'free-coding-models'
  }

  return {
    url,
    headers,
    body: buildChatCompletionPingBody(apiModelId, {}, {
      disableThinking: options.disableThinking ?? shouldUseDisabledThinkingForProvider(providerKey),
    }),
  }
}

// 📖 sendPingFetch: keep retry code tiny and ensure both attempts use the same abort signal.
async function sendPingFetch(req, signal) {
  return fetch(req.url, {
    method: 'POST', signal,
    headers: req.headers,
    body: JSON.stringify(req.body),
  })
}

// 📖 isDisabledThinkingRejected: strict OpenAI-compatible gateways may reject
// 📖 unknown root fields. We only retry when the status and error text names
// 📖 the optional `thinking` control, avoiding retries for real model failures.
async function isDisabledThinkingRejected(resp, req) {
  if (!req?.body?.thinking || !DISABLED_THINKING_RETRY_STATUSES.has(resp.status)) return false
  try {
    const text = await resp.clone().text()
    return /thinking/i.test(text)
  } catch {
    return false
  }
}

// 📖 Provider billing-notice sniffing (issue #190): models that left the free
// 📖 tier answer HTTP 200 with the error embedded in the completion content.
// 📖 Status codes alone mark them healthy, so sniff the body and surface 402
// 📖 (Payment Required) instead. The provider-scoped marker table is shared
// 📖 with the router (see ./provider-error-content.js), so non-pollinations
// 📖 providers are never sniffed (avoids false positives).
async function isProviderErrorContent(resp, providerKey) {
  try {
    const body = await resp.clone().json()
    // 📖 The notice table lives in ./provider-error-content.js so the router
    // 📖 (issue #209) reads the SAME knowledge instead of duplicating markers.
    // 📖 Probes use `loose` mode to keep the historical #190 verdicts; the
    // 📖 router uses strict notice detection so a real answer quoting
    // 📖 "credits" is never dropped.
    return detectProviderErrorContentInPayload(providerKey, body, { mode: 'loose' }).detected
  } catch {
    return false
  }
}

// 📖 ping: Send a single chat completion request to measure model availability and latency.
// 📖 providerKey and url determine provider-specific request format.
// 📖 apiKey can be null — in that case no Authorization header is sent.
// 📖 A 401 response still tells us the server is UP and gives us real latency.
// 📖 Returns { code, ms, quotaPercent }
export async function ping(apiKey, modelId, providerKey, url) {
  // 📖 Cloudflare zero-setup (issue #181): before building the request, give the
  // 📖 account-id resolver a chance to auto-discover the id from the stored API
  // 📖 key. Done BEFORE the timer starts so a one-time discovery round-trip never
  // 📖 pollutes the measured latency or races PING_TIMEOUT. No-op when the id is
  // 📖 already known from env/cache/config.
  if (providerKey === 'cloudflare') {
    await ensureCloudflareAccountId()
  }
  const ctrl  = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), PING_TIMEOUT)
  const t0    = performance.now()
  try {
    let req = buildPingRequest(apiKey, modelId, providerKey, url)
    let resp = await sendPingFetch(req, ctrl.signal)
    if (await isDisabledThinkingRejected(resp, req)) {
      markDisabledThinkingUnsupported(providerKey)
      req = buildPingRequest(apiKey, modelId, providerKey, url, { disableThinking: false })
      resp = await sendPingFetch(req, ctrl.signal)
    }
    // 📖 Provider circuit-breaker (issue #146): openrouter + similar gateways rate-limit
    // 📖 at the provider/key level, not per-model. A 429 means the WHOLE key is paused,
    // 📖 often for hours — re-pinging every model every 2-30s would burn the quota in minutes.
    // 📖 Honour Retry-After header + the OpenRouter body "try again N seconds later".
    if (resp.status === 429) {
      const retryMs = await extractRetryAfterFromResponse(resp)
      if (retryMs > 0) pauseProviderQuota(providerKey, retryMs)
    }
    // 📖 Normalize all HTTP 2xx statuses to "200" so existing verdict/avg logic still works.
    let code = resp.status >= 200 && resp.status < 300 ? '200' : String(resp.status)
    // 📖 Provider billing notice (issue #190): a 200 whose completion content is
    // 📖 the credits error means the model is NOT usable on a free key. Report
    // 📖 402 so rows show a failure instead of a fake-healthy green.
    if (code === '200' && hasProviderErrorContentRules(providerKey) && (await isProviderErrorContent(resp, providerKey))) {
      code = '402'
    }
    // 📖 Passive quota tracker (t2): parse the response headers via the shared module.
    // 📖 1) Write to the passive snapshot map so /stats + TUI footer see live quota.
    // 📖 2) Return the percent number for the per-call consumer below.
    const extracted = _extractQuotaFromModule(resp.headers)
    _processResponseHeadersFromModule(providerKey, resp.headers)
    return {
      code,
      ms: Math.round(performance.now() - t0),
      quotaPercent: extracted ? extracted.percent : null,
      rateLimits: extractRateLimits(resp.headers),
    }
  } catch (err) {
    const isTimeout = err.name === 'AbortError'
    return {
      code: isTimeout ? '000' : 'ERR',
      ms: isTimeout ? 'TIMEOUT' : Math.round(performance.now() - t0),
      quotaPercent: null,
      rateLimits: null,
    }
  } finally {
    clearTimeout(timer)
  }
}

// 📖 getHeaderValue: Helper to extract header value from Headers object or plain object.
// 📖 Returns null if headers is null or key is not found.
function getHeaderValue(headers, key) {
  if (!headers) return null
  if (typeof headers.get === 'function') return headers.get(key)
  return headers[key] ?? headers[key.toLowerCase()] ?? null
}

// 📖 extractQuotaPercent: Parse rate limit headers to calculate remaining quota percentage.
// 📖 Checks multiple header variants (x-ratelimit-*, ratelimit-*, etc.).
// 📖 Returns value clamped 0–100, or null if quota headers not present.
export function extractQuotaPercent(headers) {
  const variants = [
    ['x-ratelimit-remaining', 'x-ratelimit-limit'],
    ['x-ratelimit-remaining-requests', 'x-ratelimit-limit-requests'],
    ['x-ratelimit-remaining-requests-day', 'x-ratelimit-limit-requests-day'],
    ['x-ratelimit-remaining-tokens', 'x-ratelimit-limit-tokens'],
    ['x-ratelimit-remaining-tokens-minute', 'x-ratelimit-limit-tokens-minute'],
    ['ratelimit-remaining', 'ratelimit-limit'],
    ['ratelimit-remaining-requests', 'ratelimit-limit-requests'],
  ]

  for (const [remainingKey, limitKey] of variants) {
    const remainingRaw = getHeaderValue(headers, remainingKey)
    const limitRaw = getHeaderValue(headers, limitKey)
    const remaining = parseFloat(remainingRaw)
    const limit = parseFloat(limitRaw)
    if (Number.isFinite(remaining) && Number.isFinite(limit) && limit > 0) {
      const pct = Math.round((remaining / limit) * 100)
      return Math.max(0, Math.min(100, pct))
    }
  }

  return null
}

// 📖 extractRateLimits (issue #217): report the limits a provider DECLARES in its
// 📖 response headers, so `--json` callers can pick a model by real capacity.
// 📖 Only headers whose window is explicit in their name map to a per-minute or
// 📖 per-day field. The generic `x-ratelimit-limit-requests` / `-tokens` family has
// 📖 no fixed window across providers (per minute on OpenAI, per day for Groq
// 📖 requests), so it is reported as-is under `requests` / `tokens` instead of guessed.
// 📖 Every field the provider does not send stays null; returns null when the
// 📖 response carries no rate-limit header at all.
export function extractRateLimits(headers) {
  const num = (...keys) => {
    for (const key of keys) {
      const value = parseFloat(getHeaderValue(headers, key))
      if (Number.isFinite(value)) return value
    }
    return null
  }
  const pair = (limitKeys, remainingKeys) => {
    const limit = num(...limitKeys)
    const remaining = num(...remainingKeys)
    return limit === null && remaining === null ? null : { limit, remaining }
  }
  const limits = {
    requestsPerMinute: num('x-ratelimit-limit-requests-minute', 'ratelimit-limit-requests-minute'),
    requestsPerDay: num('x-ratelimit-limit-requests-day', 'x-ratelimit-limit-day', 'ratelimit-limit-requests-day'),
    tokensPerMinute: num('x-ratelimit-limit-tokens-minute', 'ratelimit-limit-tokens-minute'),
    requests: pair(
      ['x-ratelimit-limit-requests', 'x-ratelimit-limit', 'ratelimit-limit-requests', 'ratelimit-limit'],
      ['x-ratelimit-remaining-requests', 'x-ratelimit-remaining', 'ratelimit-remaining-requests', 'ratelimit-remaining'],
    ),
    tokens: pair(['x-ratelimit-limit-tokens'], ['x-ratelimit-remaining-tokens']),
  }
  return Object.values(limits).some(v => v !== null) ? limits : null
}

// ─── Provider endpoint quota polling ─────────────────────────────────────────

// 📖 fetchProviderQuotaPercent: Fetch quota for a provider from dedicated endpoint/headers.
// 📖 Delegates to unified module entrypoint (handles openrouter + siliconflow + others).
// 📖 The module implements TTL cache and error backoff internally.
export async function fetchProviderQuotaPercent(providerKey, apiKey) {
  return _fetchProviderQuotaFromModule(providerKey, apiKey)
}

// 📖 getProviderQuotaPercentCached: Wrapper for cached provider quota fetching.
// 📖 The module already implements TTL cache and error backoff internally.
// 📖 This wrapper preserves the existing call-site API from bin/free-coding-models.js.
export async function getProviderQuotaPercentCached(providerKey, apiKey) {
  return fetchProviderQuotaPercent(providerKey, apiKey)
}

// 📖 usagePlaceholderForProvider: Return display token for Usage column.
// 📖 '--' means this provider can expose a real remaining percentage once telemetry arrives.
// 📖 '🟢' means the provider is usable, but a live remaining % is not applicable/reliable.
export function usagePlaceholderForProvider(providerKey) {
  return supportsUsagePercent(providerKey) ? '--' : '🟢'
}
