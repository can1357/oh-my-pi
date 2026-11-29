# Changelog

## [Unreleased]

### Fixed

- Fixed GitHub Copilot authentication with `--no-gateway`. Direct-auth runs now pass only the active credential as `COPILOT_GITHUB_TOKEN` instead of `GITHUB_TOKEN` and preserve tokens explicitly set with `--env` ([#20624](https://github.com/can1357/oh-my-pi/pull/20624) by [@eggpeat](https://github.com/eggpeat)).
