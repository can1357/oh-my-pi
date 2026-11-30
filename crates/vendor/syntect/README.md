# syntect (vendored)

Vendored copy of [syntect](https://github.com/trishume/syntect) 5.3.0, the
crates.io release. The workspace `Cargo.toml` routes the registry dependency
here through `[patch.crates-io]`. MIT licensed; see `LICENSE.txt`.

## Local changes

- `src/parsing/parser.rs`: the 100-level stack cap also refuses a `set` of
  several contexts (`deepens_stack`), not only a `push`. Such a `set` replaces
  one level with all of its contexts, so it deepens the stack like a `push`.
  With only `push` capped, a grammar that falls back to multi-context `set`s
  once its pushes are refused grows the stack without consuming input and
  `ParseState::parse_line` never returns. The bundled JavaScript syntax does
  this: sixteen unclosed `test('example', async () => {` lines reach the cap,
  and the next line spun forever at one byte with the stack past 25,000
  levels, freezing `highlightCode` on the JS thread
  ([#21133](https://github.com/can1357/oh-my-pi/issues/21133)). With the fix
  the parser stops at the cap and leaves the rest of the line in its current
  scope, as it already did for a refused `push`. Upstream `master` still caps
  only `push`, `branch` and `embed`.
- `Cargo.toml`: `publish = false`, `rust-version` inherited from the
  workspace, a `[lints.clippy]` block that keeps the workspace's lint config
  off upstream code, and no examples, tests, benches, dev-dependencies or
  profiles (their sources and the `testdata` submodule are not vendored). The
  crates.io `Cargo.lock`, `Cargo.toml.orig`, `Readme.md`, `DESIGN.md`,
  `CHANGELOG.md` and VCS metadata are dropped; `BUILD.bazel` and
  `rustfmt.toml` are workspace wiring.

Everything else is byte-identical to the 5.3.0 release.

Remove this directory and its `[patch.crates-io]` entry once a syntect release
caps multi-context `set`s.
