Recurring web watches on Parallel, Firecrawl or Exa: create one, list them, poll what they found, delete them. Results are polled with `events`; no webhook receiver is needed (Exa alone requires `webhook_url`).

<instruction>
- `create`: `query` watches the web for new developments; `urls` (Firecrawl) diffs known pages on each check. `frequency` is `<n>h|d|w`, 1h to 30d, default `1d`; Firecrawl takes only 1h, 2h, 3h, 4h, 6h, 8h, 12h, 1d or 1w. `goal` (Firecrawl) says what counts as a meaningful change. Provider defaults to the first configured of parallel, firecrawl, exa (`urls` or `goal` → firecrawl; Parallel and Exa reject both). With `urls`, pass `query` or `goal`, not both.
- `list`: every configured provider unless `provider` is set; `cursor` needs `provider`.
- `events`: newest first; each item is one detected change (Parallel), check (Firecrawl) or run (Exa) with its links. Page with `cursor`.
- `delete`: stops the monitor for good (Parallel cancels it). Provider is inferred from the id.
</instruction>

<caution>
Monitors bill on every run until deleted: Parallel per execution (`lite` processor), Firecrawl the scrape/search credits of each check plus 1 credit per judged change, Exa one search per run. Create only what the user asked for, prefer the longest useful `frequency`, and delete monitors you created for a test.
</caution>
