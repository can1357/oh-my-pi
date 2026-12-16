# Changelog

## [Unreleased]

### Added

- Harbor runs can use providers defined only in the host's `models.yml` (for example a custom fal or SGLang endpoint) without exposing their credentials to task containers. OAuth providers and per-model `headers` or `baseUrl` overrides are rejected at startup.
- `metaharness harbor --spotlight` enables omp's Spotlight experiment in task containers, ranked through the auth gateway with the host's stencil.so login; `--resume` keeps it.
- Harbor runs whose enforced agent timeout differs from the task's (for example under a timeout multiplier) now tell the agent the real wall-clock limit.

### Changed

- Harbor runs now fail at startup when the auth gateway is unreachable instead of warning and continuing.

### Fixed

- Harbor runs on macOS, OrbStack and Docker Desktop now grade tasks that lock down `/logs/verifier` the same as a Linux host: the verifier log dir stays inside the container, so its permissions hold (`--isolate-verifier-logs auto|on|off`).
- `--install source` runs under `DOCKER_DEFAULT_PLATFORM=linux/amd64` now mount the x64 Bun and dependencies the emulated task containers need, instead of the daemon's native arm64 ones.
- Harbor runs no longer forward the host's `PI_*` environment (including secrets and prompt overrides loaded from omp's `.env` files) into task containers; only `--env` values are passed.
- Harbor runs work again after the repository's Bun requirement became `>=1.4.4`: the source-mount dependency build no longer fails with an invalid image tag, and published/local installs no longer install Bun 1.4.0 inside task containers.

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
