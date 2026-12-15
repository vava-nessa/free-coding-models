/**
 * @file src/lib/site.ts
 * @description Site-wide constants for free-coding-models website.
 */

import { MODELS, sources } from 'fcm-sources'

// 📖 Catalog counts are computed from the vendored catalog (kept in sync with the app by
// 📖 scripts/sync-website.mjs), never typed by hand: rounded down to the ten ("190+") so the
// 📖 claim is always true and stays stable between provider audits.
export const PROVIDER_COUNT = Object.keys(sources).length
export const MODELS_LABEL = `${Math.floor(MODELS.length / 10) * 10}+`

export const site = {
  name: 'free-coding-models',
  tagline: `${MODELS_LABEL} Free AI Coding Models with Auto-Failover & Health Checks`,
  description:
    // 📖 Six providers are named, the rest are counted.
    `Aggregate ${MODELS_LABEL} free AI coding models across NVIDIA NIM, Groq, Cerebras, Google AI Studio, OpenRouter, Pollinations and ${PROVIDER_COUNT - 6} more providers, with automatic health checks, latency sorting, SWE score ranking, and seamless CLI, Desktop and OpenCode integration.`,
  url: 'https://free-coding-models.dev',
  repo: 'https://github.com/vava-nessa/free-coding-models',
  npm: 'https://www.npmjs.com/package/free-coding-models',
  issues: 'https://github.com/vava-nessa/free-coding-models/issues',
  author: 'Vanessa Depraute',
  authorUrl: 'https://vanessadepraute.dev',
  authorProfileUrl: 'https://free-coding-models.dev/creator',
  github: 'https://github.com/vava-nessa',
  linkedin: 'https://www.linkedin.com/in/vanessa-depraute-310b801ba/',
  twitter: 'https://x.com/vavanessadev',
} as const

export const INSTALL_COMMAND = 'npm install -g free-coding-models'
