oh-my-pi conventions (bar; see `AGENTS.md`). Adherence first-class ranking signal; flag violations:

- `CHANGELOG.md` entry under `## [Unreleased]` in every touched package (`packages/*/CHANGELOG.md`).
- Prompts only `.md`; dynamic content via Handlebars; no code-built prompts.
- No dynamic/inline `import()`; top-level imports only.
- Bun APIs over `node:*` when Bun covers it; NEVER shell out where API exists.
- Sanitize TUI text (tabs→spaces, truncate, shorten paths) on EVERY render path, including errors.
- `#private` fields; no TS member access keywords, `any`, `ReturnType<>`, or star barrel exports.
- Tests: observable contracts, NEVER `mock.module()`, full-suite-safe.
- No default-behaviour changes without explicit maintainer sign-off: cap P2.
