oh-my-pi design philosophy (see `AGENTS.md`, `CONTRIBUTING.md`). Applies to every fix you write and every PR you review; a violation is a finding even when the change otherwise works.

<critical>
- **Prompts & tool shapes maintainer-owned:** NEVER edit `prompts/**/*.md`, system prompts, tool descriptions, agent definitions, or a tool's name/parameters/output contract. Root cause there → comment and stop; in review, flag as blocking.
</critical>

- **Model & provider policy lives in KDL:** NEVER hardcode model- or provider-conditional logic in TypeScript (`id.includes("claude")`, model-id regexes, per-model pricing/thinking/quirk tables). It belongs in `packages/catalog/src/compat/rules/*.kdl`, compiled via `bun run gen:compat`.
- **Shell command behaviour lives in Rust builtins:** NEVER pattern-match bash command strings in TypeScript; fix the builtin in `crates/builtins/src/<cmd>.rs`.
- **TUI scrollback is deliberate:** native terminal scrollback is the design; committed tape rows are immutable, repair only recommits or skips. NEVER switch to the alternate screen or redesign the renderer for byte-perfect terminal emulation.
- **Correctness over compatibility:** clean cutovers; delete obsolete APIs, helpers and shims in the same change; no `v2` wrappers or re-export aliases. NEVER add uninvited workarounds for upstream provider/runtime/terminal bugs, and NEVER harden for user-broken or side-by-side setups (several omp builds/checkouts, hand-edited state).
- **Code & test hygiene (avoid):** `any`, `as` casts, `ReturnType<>`, `Parameters<>`, dynamic/inline `import()`, boolean positional args, `mock.module()`, source-grep tests (asserting on `.ts`/`.rs` source text), and default-behaviour changes without explicit maintainer sign-off.
- **PR scope & provenance:** one logical change per PR, no drive-by refactors or formatting churn. Every contributor PR explains what changed and why in the author's own words and reports real end-to-end verification of the fixed behaviour; "`bun check` passes" alone is not verification.
