# Changelog

## [Unreleased]

### Added

- Replay the bundled TypeScript edits offline with `bun adapters/edit/hashline-tokens.ts` to compare token counts and full-diff digests. ([#22768](https://github.com/can1357/oh-my-pi/pull/22768) by [@LangYa466](https://github.com/LangYa466))

### Fixed

- `--guided` now shows valid Hashline patches with a snapshot tag and numbered `PUT` and `CUT` operations. ([#22768](https://github.com/can1357/oh-my-pi/pull/22768) by [@LangYa466](https://github.com/LangYa466))
- omp trials on Docker no longer lose the agent to the out-of-memory killer when it kills a second process right after the program that ran out of memory.
- `--resume` keeps the job's original Docker Compose overlay, so Harbor no longer rejects the resume after deleting the trials selected for re-run.

## [19.7.1] - 2026-12-17

### Added

- Harbor runs can use custom providers defined in the host’s `models.yml` without exposing their credentials to task containers. OAuth providers and per-model `headers` or `baseUrl` overrides are rejected at startup.
- Use `metaharness harbor --spotlight` to enable omp’s Spotlight experiment in task containers. Ranking uses the host’s stencil.so login through the auth gateway, and `--resume` preserves the setting.
- Harbor tells the agent its effective wall-clock limit when it differs from the task’s configured timeout, such as when a timeout multiplier is applied.

### Changed

- Harbor now stops at startup if the auth gateway is unreachable instead of warning and continuing.

### Fixed

- Harbor now grades tasks that restrict access to `/logs/verifier` consistently across Linux, macOS, OrbStack, and Docker Desktop. Use `--isolate-verifier-logs auto|on|off` to control verifier log isolation.
- Fixed Harbor source installs (`--install source`) under `DOCKER_DEFAULT_PLATFORM=linux/amd64` on ARM hosts and restored compatibility with the repository’s Bun 1.4.4 minimum across source, published, and local installs.
- Harbor no longer automatically passes host `PI_*` variables, including secrets and prompt overrides loaded from omp’s `.env` files, into task containers. Use `--env` to pass values explicitly.

## [19.6.0] - 2026-12-12

### Fixed

- `bench:tb` default flash pool no longer includes models OpenRouter retired (`tencent/hy3`, `poolside/laguna-s-2.1`); it now runs `tencent/hy4-flash` instead
- Harbor runs that the benchmark runner starts no longer send usage telemetry to PostHog unless you set a non-blank `HARBOR_TELEMETRY`. `--dry-run` prints the value ([#22559](https://github.com/can1357/oh-my-pi/pull/22559) by [@sjawhar](https://github.com/sjawhar)).

## [19.4.10] - 2026-12-09

### Breaking Changes

- Sandbox disk size now comes from the team's `max_disk_mb` setting. Per-task `storage_mb` no longer controls disk allocation.

### Added

- Terminal-Bench tasks can use providers defined only in the host's `models.yml` without exposing provider credentials to task VMs. These providers do not support OAuth or per-model `headers` or `baseUrl` overrides; runs reject those settings at startup.

### Changed

- The runner discovers gateway-served providers from the gateway's `/v1/models` endpoint and fails the run if the gateway is unreachable or returns an error.
- The Terminal-Bench runner now uses Vibemon's E2B-compatible API. It authenticates with a team API key (read from `E2B_API_KEY` by default) and checks connectivity and authentication before starting tasks.
- Runs reuse task image templates when the image digest and VM size match, reducing repeated setup. Tasks retain the image's configured environment variables and working directory.

## [19.4.0] - 2026-11-30

### Fixed

- Fixed GitHub Copilot authentication when running with `--no-gateway`. The active credential is now passed as `COPILOT_GITHUB_TOKEN` instead of `GITHUB_TOKEN`, and tokens set explicitly with `--env` are no longer overridden ([#20624](https://github.com/can1357/oh-my-pi/pull/20624) by [@eggpeat](https://github.com/eggpeat)).
