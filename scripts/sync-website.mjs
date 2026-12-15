#!/usr/bin/env node
/**
 * @file scripts/sync-website.mjs
 * @description Keeps the marketing site (`website/`) in lockstep with the app catalog
 *              (`sources.js` + `src/core/provider-metadata.js`). One command regenerates
 *              everything that can be derived, and `--check` fails when something drifted.
 *
 * @details
 *   📖 WHY: the site used to carry hand-copied provider lists (docs pages, nav, sitemap,
 *   📖 logo marquee, meta tags). Every provider audit left it behind: retired providers
 *   📖 stayed online and new ones (FreePi, cheapllm, Runcrate) never appeared.
 *
 *   📖 What it generates (all committed, because Vercel only deploys `website/`):
 *   📖   1. website/src/_fcm-sources/sources.js        copy of the root catalog
 *   📖      website/src/_fcm-sources/release.json         current version (header badge)
 *   📖   2. website/src/_fcm-sources/provider-meta.json  per-provider facts read by the site
 *   📖      (label, signup URL, env var, free tier, details). The site builds its provider
 *   📖      cards, docs badges and nav from it, so a new provider needs no manual site work.
 *   📖   3. website/src/content/docs/providers/<key>.mdx  one docs page per provider, and the
 *   📖      pages of providers that left the catalog are deleted
 *   📖   4. the provider table in website/src/content/docs/core/providers.mdx, copied from
 *   📖      docs/providers.md (which scripts/generate-provider-table.mjs derives from sources.js)
 *   📖   5. website/public/sitemap.xml  every route + every docs page, dated from the latest
 *   📖      changelog so the output is deterministic (CI can diff it)
 *
 *   📖 Usage:
 *   📖   node scripts/sync-website.mjs           write the files (also: pnpm sync:website)
 *   📖   node scripts/sync-website.mjs --check    exit 1 and list drifted files, write nothing
 *
 *   📖 Wired into: website `predev` / `prebuild` (write), the unit tests (check) so CI and the
 *   📖 release flow fail loudly when someone edits the catalog and forgets to sync.
 *
 * @functions
 *   → buildProviderMeta  → per-provider facts consumed by website/src/lib/providers.ts
 *   → buildProviderDoc   → fills scripts/templates/provider-doc.mdx
 *   → buildSitemap       → sitemap.xml text from routes + docs files + latest changelog date
 *   → computeDesiredFiles → every generated file as { path: content }
 *   → main               → write or check
 *
 * @exports computeDesiredFiles, findStaleFiles
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const WEB = join(ROOT, 'website')
const SITE_ORIGIN = 'https://free-coding-models.dev'

const read = (p) => readFileSync(p, 'utf8')

// 📖 Routes that are real pages but have no docs file behind them.
const STATIC_ROUTES = ['/', '/models', '/changelogs', '/creator', '/docs']

/** 📖 Date of the latest release, read from `changelog/vX.Y.Z.md` ("# Changelog vX - YYYY-MM-DD"). */
function latestChangelogDate() {
  const version = JSON.parse(read(join(ROOT, 'package.json'))).version
  const file = join(ROOT, 'changelog', `v${version}.md`)
  const match = existsSync(file) ? read(file).match(/^# Changelog v\S+ - (\d{4}-\d{2}-\d{2})/) : null
  return match ? match[1] : '1970-01-01'
}

/** 📖 Facts the site needs about each provider, straight from the app's own metadata. */
function buildProviderMeta(sources, metadata, envVars) {
  return Object.entries(sources).map(([key, source]) => {
    const meta = metadata[key] ?? {}
    return {
      key,
      label: meta.label ?? source.name,
      signupUrl: meta.signupUrl ?? null,
      signupHint: meta.signupHint ?? null,
      rateLimits: meta.rateLimits ?? source.quota,
      detailedLimits: meta.detailedLimits ?? null,
      envVar: Array.isArray(envVars[key]) ? envVars[key][0] : envVars[key] ?? null,
      endpoint: source.url,
      quota: source.quota,
      quotaCode: source.quotaCode,
      models: source.models.length,
    }
  })
}

/** 📖 One docs page per provider, from the shared template. */
function buildProviderDoc(template, provider) {
  return template
    .replaceAll('%%NAME%%', provider.label)
    .replaceAll('%%TAGLINE%%', provider.quota)
    .replaceAll('%%ENVVAR%%', provider.envVar ?? `${provider.key.toUpperCase().replace(/-/g, '_')}_API_KEY`)
}

/** 📖 The provider table rows of docs/providers.md (header + separator + one row per provider). */
function readProviderTable(markdown) {
  const lines = markdown.split('\n')
  const start = lines.findIndex((line) => line.startsWith('| Provider |'))
  if (start === -1) throw new Error('docs/providers.md has no "| Provider |" table')
  let end = start
  while (end < lines.length && lines[end].startsWith('|')) end++
  return lines.slice(start, end).join('\n')
}

/** 📖 Swap the hand-copied table under "## All providers" for the generated one. */
function buildCoreProvidersDoc(current, table) {
  const heading = current.indexOf('## All providers')
  if (heading === -1) throw new Error('core/providers.mdx lost its "## All providers" heading')
  const before = current.indexOf('\n|', heading)
  let after = before
  const rest = current.slice(before + 1).split('\n')
  let consumed = 0
  while (consumed < rest.length && rest[consumed].startsWith('|')) consumed++
  after = before + 1 + rest.slice(0, consumed).join('\n').length
  return current.slice(0, before + 1) + table + current.slice(after)
}

/** 📖 All docs pages (relative slugs) found on disk, e.g. `core/providers`, `providers/groq`. */
function listDocSlugs(docsDir) {
  const slugs = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.mdx')) slugs.push(relative(docsDir, full).slice(0, -4))
    }
  }
  walk(docsDir)
  return slugs
}

function buildSitemap(docSlugs, date) {
  const docUrls = docSlugs
    .map((slug) => `/docs/${slug.replace(/\/?index$/, '')}`.replace(/\/$/, ''))
    .filter((url) => url !== '/docs')
    .sort()
  const urls = [...STATIC_ROUTES, ...docUrls]
  const lines = urls.map((url) => `  <url><loc>${SITE_ORIGIN}${url === '/' ? '/' : url}</loc><lastmod>${date}</lastmod></url>`)
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- Generated by scripts/sync-website.mjs from the routes and src/content/docs.
     Do not edit by hand: run \`pnpm sync:website\`. -->
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${lines.join('\n')}
</urlset>
`
}

/** 📖 Every generated file as { absolutePath: content }. Pure: nothing is written here. */
export async function computeDesiredFiles() {
  const { sources } = await import(pathToFileURL(join(ROOT, 'sources.js')).href)
  const { PROVIDER_METADATA, ENV_VAR_NAMES } = await import(
    pathToFileURL(join(ROOT, 'src/core/provider-metadata.js')).href
  )

  const providers = buildProviderMeta(sources, PROVIDER_METADATA, ENV_VAR_NAMES)
  const template = read(join(ROOT, 'scripts/templates/provider-doc.mdx'))
  const providersDir = join(WEB, 'src/content/docs/providers')

  const files = {
    [join(WEB, 'src/_fcm-sources/sources.js')]: read(join(ROOT, 'sources.js')),
    [join(WEB, 'src/_fcm-sources/release.json')]: JSON.stringify(
      { version: JSON.parse(read(join(ROOT, 'package.json'))).version, date: latestChangelogDate() },
      null,
      2,
    ) + '\n',
    [join(WEB, 'src/_fcm-sources/provider-meta.json')]: JSON.stringify(providers, null, 2) + '\n',
  }
  for (const provider of providers) {
    files[join(providersDir, `${provider.key}.mdx`)] = buildProviderDoc(template, provider)
  }

  const coreProvidersPath = join(WEB, 'src/content/docs/core/providers.mdx')
  files[coreProvidersPath] = buildCoreProvidersDoc(
    read(coreProvidersPath),
    readProviderTable(read(join(ROOT, 'docs/providers.md'))),
  )

  // 📖 The sitemap lists docs pages as they WILL exist after the write, not as they are now.
  const docsDir = join(WEB, 'src/content/docs')
  const generatedProviderSlugs = new Set(providers.map((p) => `providers/${p.key}`))
  const slugs = listDocSlugs(docsDir).filter(
    (slug) => !slug.startsWith('providers/') || slug === 'providers/index' || generatedProviderSlugs.has(slug),
  )
  for (const slug of generatedProviderSlugs) if (!slugs.includes(slug)) slugs.push(slug)
  files[join(WEB, 'public/sitemap.xml')] = buildSitemap(slugs, latestChangelogDate())

  return { files, providersDir, providerKeys: new Set(providers.map((p) => p.key)) }
}

/**
 * 📖 Compare the desired files with the disk. Returns the list of problems:
 *    changed / missing generated files, and provider pages of retired providers.
 */
export async function findStaleFiles() {
  const { files, providersDir, providerKeys } = await computeDesiredFiles()
  const stale = []
  for (const [path, content] of Object.entries(files)) {
    if (!existsSync(path)) stale.push(`missing  ${relative(ROOT, path)}`)
    else if (read(path) !== content) stale.push(`changed  ${relative(ROOT, path)}`)
  }
  for (const orphan of orphanProviderPages(providersDir, providerKeys)) {
    stale.push(`retired  ${relative(ROOT, orphan)} (provider is no longer in sources.js)`)
  }
  return stale
}

/** 📖 Provider docs pages whose provider left the catalog (index.mdx is hand-written, never touched). */
function orphanProviderPages(providersDir, providerKeys) {
  if (!existsSync(providersDir)) return []
  return readdirSync(providersDir)
    .filter((name) => name.endsWith('.mdx') && name !== 'index.mdx' && !providerKeys.has(name.slice(0, -4)))
    .map((name) => join(providersDir, name))
}

async function main() {
  const check = process.argv.includes('--check')
  if (check) {
    const stale = await findStaleFiles()
    if (stale.length === 0) {
      console.log('✅ website is in sync with sources.js')
      return
    }
    console.error('❌ website drifted from the app catalog:\n  ' + stale.join('\n  '))
    console.error('\nFix: run `pnpm sync:website`, then commit the result.')
    process.exit(1)
  }

  // 📖 Refresh docs/providers.md first: it is the table the site copies.
  execFileSync(process.execPath, [join(ROOT, 'scripts/generate-provider-table.mjs')], { stdio: 'ignore' })
  const { files, providersDir, providerKeys } = await computeDesiredFiles()
  let written = 0
  for (const [path, content] of Object.entries(files)) {
    if (existsSync(path) && read(path) === content) continue
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
    written++
  }
  const removed = orphanProviderPages(providersDir, providerKeys)
  for (const orphan of removed) rmSync(orphan)
  console.log(`✅ website synced: ${written} file(s) written, ${removed.length} retired page(s) removed`)
  for (const orphan of removed) console.log(`   removed ${relative(ROOT, orphan)}`)
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((err) => {
    console.error(err)
    process.exit(2)
  })
}
