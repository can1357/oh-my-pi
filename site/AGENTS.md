# Agent Notes — site (omp.sh)

Landing and docs for **omp**, a product of **Stencil**. SolidJS and Vite, deployed to Cloudflare Pages via `bun run deploy` (`bun run site:deploy` from the repo root).

## Routes

- `/` — the fixed eclipse sky, install commands, provider carousel, Transmissions, and feature catalogue.
- `/docs` and `/docs/<slug>` — the manual. The section order is in `src/docs/nav.ts`, the MDX files in `src/docs/pages/`. Keep slugs, titles, and summaries aligned. `Copy page` and the static `.md` files use the same Markdown conversion.
- `/og` — the 1200×630 social preview artboard (`#og-card`), pinned dark. Social crawlers use `public/og-image.png`.
- Unknown paths — the shared 404; old URLs in `public/_redirects` remain redirected.

The build prerenders route HTML and SEO for Cloudflare Pages, plus `sitemap.xml`, `.md` copies of the manual, and the LLM index. `wrangler.jsonc` points at `dist/`.

## Design and media

Use the shared `@stencil-hq/ui` components and styles. `vendor/stencil-ui/` contains the compiled package; do not copy source or patch the generated output within this app. The omp palette is in `src/site/palette.css` and `src/site/theme.ts`.

Transmissions plays one recorded omp session, a turn per channel. `src/home/casts/session.ompcast` is the recording; `bun scripts/films.ts` films it with Tern's own renderer into `src/home/casts/films` (per channel: a track, and an atlas and a still for each theme, in a wide and a narrow grid), which `TernReplay` replays. Nothing on the page uses WebGPU: the sky is a `quiet` `Eclipse`, painted again only as it moves. Stills cover reduced motion and Save-Data.

## Commands

```bash
bun install
bun run dev      # Vite dev server
bun run build    # typecheck, build, and prerender into dist/
bun run lint     # lint and formatting checks
```
