# Changelog

## [Unreleased]

### Changed

- Skipped-delivery payload compaction no longer strips payloads that replay can still dispatch: rate-limited skipped deliveries keep their full payload (`/replay`, retry-by-delivery-id and `robomp replay` work on them), and compaction now only blanks determinate policy skips. It runs as explicit maintenance via the new `robomp compact-payloads` command in bounded batches instead of at database open, and it frees pages for reuse without shrinking the file on disk (`VACUUM` in a maintenance window for that) — see `docs/payload-retention.md` ([#23078](https://github.com/can1357/oh-my-pi/issues/23078)).
