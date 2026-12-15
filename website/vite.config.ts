import { defineConfig } from 'vite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolve as pathResolve } from 'node:path'
import { TanStackRouterVite } from '@tanstack/router-plugin/vite'
import viteReact from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import mdx from '@mdx-js/rollup'
import remarkFrontmatter from 'remark-frontmatter'
import remarkMdxFrontmatter from 'remark-mdx-frontmatter'
import remarkGfm from 'remark-gfm'
import rehypeSlug from 'rehype-slug'
import rehypeAutolinkHeadings from 'rehype-autolink-headings'
import rehypeShiki from '@shikijs/rehype'

// 📖 Resolve the vendored `sources.js` copy. The catalog lives at the
// monorepo root (`sources.js`); `./sync-website-sources.sh` (repo root)
// copies it into `website/src/_fcm-sources/sources.js` and that vendored
// copy is committed to git. This keeps the Vercel build self-contained
// (only the `website/` subdirectory is deployed) - run the sync script
// after changing the root catalog, then commit, so builds never ship
// stale data.
const fcmSourcesPath = pathResolve(
  fileURLToPath(new URL('./src/_fcm-sources/sources.js', import.meta.url)),
)

// 📖 Catalog counts for the static <meta> tags in index.html. They are computed from the
// 📖 vendored catalog at build time, so "N free models / M providers" can never go stale.
// 📖 `%FCM_MODELS%` is rounded down to the ten ("190+"): honest and stable between audits.
// 📖 Count live models via the catalog's own flattened `MODELS` (it skips models past their
// 📖 `deprecatedAfter` date), so this matches the number the site and the app show.
const { sources: catalog, MODELS: liveModels } = (await import(pathToFileURL(fcmSourcesPath).href)) as {
  sources: Record<string, unknown>
  MODELS: unknown[]
}
const providerCount = Object.keys(catalog).length
const modelCount = liveModels.length
const catalogTokens: Record<string, string> = {
  '%FCM_MODELS%': `${Math.floor(modelCount / 10) * 10}+`,
  '%FCM_PROVIDERS%': String(providerCount),
  '%FCM_MORE_PROVIDERS%': String(providerCount - 6), // 📖 index.html names 6 providers, the rest are "N more"
}

export default defineConfig({
  server: {
    host: '0.0.0.0',
    port: 4328,
    strictPort: true,
  },
  resolve: {
    alias: {
      '~': fileURLToPath(new URL('./src', import.meta.url)),
      // 📖 Mirror the tsconfig `paths` entry so Vite can resolve the same
      // 📖 alias at build/dev time. Lets the website pull `sources.js` from
      // 📖 the project root without sprinkling relative paths everywhere.
      'fcm-sources': fcmSourcesPath,
    },
  },
  plugins: [
    TanStackRouterVite({
      routesDirectory: './src/routes',
      generatedRouteTree: './src/routeTree.gen.ts',
    }),
    {
      enforce: 'pre',
      ...mdx({
        include: /\.mdx$/,
        providerImportSource: '@mdx-js/react',
        remarkPlugins: [
          remarkGfm,
          remarkFrontmatter,
          [remarkMdxFrontmatter, { name: 'frontmatter' }],
        ],
        rehypePlugins: [
          rehypeSlug,
          [rehypeAutolinkHeadings, { behavior: 'wrap', properties: { className: 'heading-anchor' } }],
          [
            rehypeShiki,
            {
              theme: 'github-dark',
            },
          ],
        ],
      }),
    },
    viteReact(),
    tailwindcss(),
    {
      name: 'fcm-catalog-tokens',
      transformIndexHtml: (html: string) =>
        Object.entries(catalogTokens).reduce((out, [token, value]) => out.replaceAll(token, value), html),
    },
  ],
})
