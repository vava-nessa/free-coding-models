#!/usr/bin/env bash
# 📖 Kept for old habits: the website sync now lives in scripts/sync-website.mjs and covers
# 📖 far more than the sources.js copy (provider pages, table, sitemap, version badge).
# 📖 Same as `pnpm sync:website`. A GitHub workflow (.github/workflows/sync-website.yml)
# 📖 also runs it after every push to main, so forgetting it is no longer a problem.
set -euo pipefail
exec node "$(cd "$(dirname "$0")" && pwd)/scripts/sync-website.mjs" "$@"
