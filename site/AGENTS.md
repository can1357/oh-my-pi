# Agent Notes — site (omp.sh)

Landing + docs for **omp** (omp.sh), a product of **Stencil** (stencil.so).
React + Vite + Tailwind v4, deployed to Cloudflare Pages via `bun run deploy` (`bun run site:deploy` from the repo root).

## Structure

- `/` — `src/routes/Landing.tsx`: a single non-scrolling viewport (desktop).
  The stencil.so eclipse artwork (`Poster.tsx`) fills the void; `Hero.tsx`
  anchors the typesetter + install row low-left; `Footer.tsx` carries the
  Stencil lockup, product links, and the © chip. Deliberately small until
  omp² ships.
- `/docs/*` — `src/routes/Docs.tsx` shell + MDX pages in `src/routes/docs/`,
  lazy-loaded per group (`start`, `capabilities`, `customization`,
  `reference`, `models`, `programmatic`).
- SEO is prerendered at build time: `src/entry-server.tsx` renders `/`, `/docs`, and every `flatPages` route with React 19 `prerender` + `StaticRouter` (per-route head from `src/components/Seo.tsx`; docs descriptions are MDX frontmatter `description`, else the first rendered paragraph), and `scripts/prerender.ts` writes flat `dist/index.html`, `dist/docs.html`, `dist/docs/<slug>.html` (no trailing slashes), `dist/404.html` (noindex; unknown paths render `NotFound`), and a generated `dist/sitemap.xml` — there is no `public/sitemap.xml` by design.
- `/vs/*` was deleted; `public/_redirects` 301s it to `/`.

## Design system — hybrid Cyanotype

Stencil chassis, omp product color. Tokens in `src/styles.css`.

- **The poster**: `src/poster/still.ts` (CPU still) and `src/gen/`
  (wasm-bindgen WebGPU renderer) are vendored bit-exact from
  `@stencil-hq/ui` in the stencil repo — never hand-edit; re-copy to update.
  `Poster.tsx` ports the upstream lifecycle to React (still first, wasm
  when WebGPU exists, reduced-motion honored). omp differentiates the art
  via the renderer's native `hue` parameter (`<Poster hue={41} />` — the
  CSS hue-rotate matrix applied to the palette inside the wasm/CPU
  renderers, no filter layer) plus `scaleY(-1)` (limb rises bottom-right
  instead of overhead) and a faint scanline pass in `Landing.tsx`.
- **Pure black chassis**: page `#000`, surfaces `ink-1/2/3`
  (`#0a0a0c → #121216 → #1a1a20`), hairline rules (`--rule` white/8%).
  Page grain: 2px conic checker at 3% white on `body`.
- **Square everything**: `border-radius: 0`, no shadows, no glass.
- **No decorative motion**: the only animation is the terminal caret blink.
  No reveal/stagger/drift/shimmer.
- **omp product color**: magenta lead (`--accent`), cyan reply
  (`--accent-2`), iris between — the π mark gradient. Cyan also flags omp²
  status lines.
- **Type**: Geist for everything human, JetBrains Mono for terminal/labels.
  Mono microlabels are 10–11px uppercase, tracking 0.18–0.28em.

## Brand

- π mark: `PiMark.tsx` (gradient; `monochrome` for dense chrome).
- Stencil: `StencilLogo.tsx` (full-color master, display size — the hero
  monument) and `StencilMark.tsx` (monochrome currentColor, small chrome).
  Both are verbatim from the brand masters in the stencil repo; never redraw.
- Attribution: hero panel ("a stencil product" / stencil.so), footer chip,
  `© 2025–2026 Stencil`. `index.html` JSON-LD Organization is Stencil.

## Copy voice

Declarative, technical, concrete tokens (commands, flags, real numbers).
No memes, no superlatives, no hedging, no AI-tells (rule-of-three lists,
"X is not Y but Z" parallels). omp² gets named — "in development at
Stencil" — never feature-promised or dated.

## Media

`tapes/` holds VHS tapes for real TUI captures (see the `record-omp-media`
skill). Real omp session loops (mp4 + poster webp) are served from
`https://cdn.stencil.so/omp/clips/<id>.*`, never committed: `clips/` (gitignored)
is the local copy the skill writes and `bun run clips:upload` pushes to R2
(`/clips/*` on omp.sh redirects there). `public/handoffs/` holds two stills,
restored from the pre-Stencil landing. The landing's transmissions grid
(`Transmissions.tsx`) is an eight-icon desktop rail at the left edge: hovering
a glyph tunes its capture. Mobile places an
eight-icon tap row below the provider carousel when it fits, otherwise a
compact grid; swipes change the active capture. The feed covers the hero and
plays behind a scanline pass — `object-contain` on the black chassis hides
the letterbox.
Playback is click-initiated only; reduced motion holds the poster frame.
`src/gen/poster_bg.wasm` (~1.5 MB, lazy-loaded chunk) is the only other
heavy asset; clips load nothing until tuned.

## Commands

```bash
bun run dev      # vite dev server
bun run build    # tsc -b && vite build
bun run lint     # oxlint + oxfmt --check on src, vite.config.ts
```
