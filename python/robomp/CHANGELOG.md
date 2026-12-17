# Changelog

## [Unreleased]

### Fixed

- Keep all webhook and reconcile SQLite calls off the event loop: routing, rate-limit admission, auto-close cancellation and event writes now run in worker threads, so a queueable webhook contending on the database lock can no longer wedge the dashboard ("syncing…" stall, [#22934](https://github.com/can1357/oh-my-pi/issues/22934)). Stale reconcile page snapshots also no longer overwrite a newer webhook update ([#23222](https://github.com/can1357/oh-my-pi/pull/23222) by [@koeria](https://github.com/koeria))
