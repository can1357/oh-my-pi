# Changelog

## [Unreleased]

### Added

- Served providers defined only in the host `models.yml` through a per-run loopback forwarder that resolves their credentials on the host, rejecting OAuth and per-model `headers`/`baseUrl` at startup

### Changed

- Detected gateway-served providers from the gateway's `/v1/models` and failed the run when the gateway cannot be reached or answers with an error
- Pointed the Terminal-Bench runner at the Vibemon cluster driver's E2B-compatible API with team API key auth (default `$E2B_API_KEY`) and a health/auth preflight
- Built each task image into a reusable template keyed by image digest and VM size
- Tunnelled the local omp auth gateway and a per-run provider forwarder into guests so provider credentials never enter task VMs
- Re-applied image Env and WorkingDir from the registry because templates and guest commands do not carry them
- Took sandbox disk size from the team's `max_disk_mb` instead of each task's `storage_mb`

## [19.4.0] - 2026-11-30

### Fixed

- Fixed GitHub Copilot authentication when running with `--no-gateway`. The active credential is now passed as `COPILOT_GITHUB_TOKEN` instead of `GITHUB_TOKEN`, and tokens set explicitly with `--env` are no longer overridden ([#20624](https://github.com/can1357/oh-my-pi/pull/20624) by [@eggpeat](https://github.com/eggpeat)).
