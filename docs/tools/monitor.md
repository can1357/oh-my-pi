# monitor

> Create, list, poll and delete recurring web monitors on Parallel Monitor, Firecrawl monitoring or Exa Monitors. Results are polled with `events`, so no webhook receiver is needed.

## Source

- Entry: `packages/coding-agent/src/tools/monitor.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/monitor.md`
- Key collaborators:
   - `packages/coding-agent/src/web/monitor/index.ts`: backend registry, frequency parsing, provider inference from ids, credential lookup.
   - `packages/coding-agent/src/web/monitor/types.ts`: normalized monitor/event shapes and the shared HTTP helper.
   - `packages/coding-agent/src/web/monitor/parallel.ts`: Parallel `/v1/monitors` (event stream monitors).
   - `packages/coding-agent/src/web/monitor/firecrawl.ts`: Firecrawl `/v2/monitor` (page diffs and web-scale search targets).
   - `packages/coding-agent/src/web/monitor/exa.ts`: Exa `/monitors` (scheduled searches).

## Availability and approval

- Off by default; enable with `monitor.enabled: true`. Monitors bill the provider on every run until deleted.
- Credentials: `PARALLEL_API_KEY`, `FIRECRAWL_API_KEY` (honours `FIRECRAWL_BASE_URL`), `EXA_API_KEY`, or stored `parallel` / `firecrawl` / `exa` API keys. At least one is required.
- Read approval: `list`, `events`. Exec approval: `create`, `delete`.

## Inputs

| Field         | Type                                 | Required       | Description                                                                                          |
| ------------- | ------------------------------------ | -------------- | ---------------------------------------------------------------------------------------------------- |
| `op`          | `create \| list \| events \| delete` | Yes            | Operation.                                                                                           |
| `provider`    | `parallel \| firecrawl \| exa`       | No             | Backend. See defaults below.                                                                         |
| `id`          | `string`                             | events, delete | Monitor id.                                                                                          |
| `query`       | `string`                             | create         | What to watch the web for. With `urls` it only serves as the `goal`, so pass one of the two.         |
| `urls`        | `string[]`                           | No             | Firecrawl only: pages to diff on each check.                                                         |
| `goal`        | `string`                             | No             | Firecrawl only: what counts as a meaningful change. Defaults to `query`; turns on Firecrawl judging. |
| `name`        | `string`                             | No             | Display name (Parallel stores it as metadata).                                                       |
| `frequency`   | `string`                             | No             | `<n>h`, `<n>d` or `<n>w`, 1h to 30d. Default `1d`.                                                   |
| `webhook_url` | `string`                             | Exa only       | Public HTTPS push target. Exa rejects monitors without one; optional elsewhere.                      |
| `limit`       | `number`                             | No             | Page size: list 20, events 10, max 50.                                                               |
| `cursor`      | `string`                             | No             | Next-page token from a previous result.                                                              |

## Operations

- `create`: provider defaults to the first configured of `parallel`, `firecrawl`, then `exa` when `webhook_url` is set; `urls` or `goal` selects `firecrawl`, and Parallel and Exa reject both.
   - Parallel: `event_stream` monitor on `query`, `lite` processor, `frequency` passed through. A `webhook_url` receives `monitor.event.detected` only.
   - Firecrawl: `scrape` target for `urls`, else a `search` target for `query` with a search window that covers one interval. The schedule becomes a UTC cron, and cron steps restart every day and month, so only `1h`, `2h`, `3h`, `4h`, `6h`, `8h`, `12h`, `1d` and `1w` repeat at an even interval; other values are rejected before the API call.
   - Exa: scheduled search on `query` with an `interval` trigger. The webhook secret Exa returns is not shown. The tool does not create Exa URL monitors.
- `list`: all configured providers unless `provider` is set; a failing provider is reported next to the others' results. `cursor` is rejected without `provider`; a provider with more monitors than `limit` gets a line naming the `provider` and `cursor` to page it. Exa URL monitors created outside omp are listed too.
- `events`: newest first. Parallel returns one item per detected change with its citations; Firecrawl one item per check, with changed/new/removed pages, judge reasons and diff excerpts (checks are read one at a time, at most 100 pages per check and 20,000 diff characters per call; the rest are counted); Exa one item per run with its results.
   - Firecrawl pages the judge rejected for the `goal` are marked `not meaningful`.
   - When a Firecrawl check's pages cannot be loaded, the check keeps its date, status and counts plus the error. A rate limit, timeout or network failure also stops loading pages for the remaining checks.
   - Exa URL monitor runs link only changed and failed pages. Exa returns the first 25 pages of a run; a run with more says so.
- `delete`: provider is inferred from the id (Parallel `monitor_` plus hex digits, Firecrawl UUIDs, Exa 26-character ids or `monitor_` plus other letters). Parallel has no delete, so the monitor is cancelled, which is permanent. It succeeds only when the response confirms it: Parallel returns the monitor as `cancelled`, Firecrawl `success: true`, Exa the deleted monitor.

## Outputs

Text listing of monitors or events, with a `More results: pass cursor "…"` line when another page exists. `details` carries `op`, `provider`, normalized `monitors` or `events`, `nextCursor` and per-provider `errors`.

## Errors

- No configured provider, or no key for the requested one.
- An id whose provider cannot be inferred and no `provider`.
- Invalid `frequency`, a Firecrawl interval that does not fit a cron schedule, `urls` or `goal` sent to Parallel or Exa, `urls` or `goal` without a Firecrawl key, Exa without `webhook_url`, or `urls` with both `query` and `goal`.
- `list` with `cursor` but no `provider`, or a Firecrawl cursor that is not a number.
- Provider HTTP errors surface as `<provider> monitor API error (<status>): <message>`. A success response that is not JSON, or has no result list, is an error too, not an empty result.
