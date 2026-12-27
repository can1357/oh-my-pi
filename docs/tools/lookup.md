# lookup

> Run one structured vertical search (places, shopping, flights, hotels, images, entities, jobs, events, news, trends) and return normalized items with prices, ratings, addresses, times and links.

## Source

- Entry: `packages/coding-agent/src/tools/lookup.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/lookup.md`
- Key collaborators:
   - `packages/coding-agent/src/web/lookup/index.ts`: backend registry, per-kind automatic order, selection and fallback.
   - `packages/coding-agent/src/web/lookup/types.ts`: `LookupQuery`, `LookupItem`, `LookupResponse`, `LookupBackend`, `LookupError`.
   - `packages/coding-agent/src/web/lookup/providers/parallel.ts`: Parallel Places, Shopping, Flights, Hotels, Images and FindAll entity search.
   - `packages/coding-agent/src/web/lookup/providers/serpapi.ts`: SerpApi Google Maps (and Maps reviews), Shopping (and Amazon), Flights, Hotels, Images, Jobs, Events, News and Trends; transport shared with `web/search/providers/serpapi.ts`.
   - `packages/coding-agent/src/web/parallel.ts`: shared Parallel error and JSON parsing.
   - `packages/coding-agent/src/web/settings.ts`: `providers.lookup`.
   - `packages/coding-agent/src/tools/settings.ts`: `lookup.enabled`.

## Inputs

| Field         | Type                                                                                                                    | Required | Description                                                                                                                                                                 |
| ------------- | ----------------------------------------------------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`        | `"places" \| "shopping" \| "flights" \| "hotels" \| "images" \| "entities" \| "jobs" \| "events" \| "news" \| "trends"` | Yes      | Vertical to search. A kind no configured backend serves fails naming the credential to set.                                                                                 |
| `query`       | `string`                                                                                                                | Per kind | What to find: a place type or name, a product, an image subject, or a description of the companies or people.                                                               |
| `location`    | `string`                                                                                                                | Per kind | Places: city, neighborhood, address or postal code. Hotels: where to stay (falls back to `query`). Shopping and images: a 2-letter country code; other values are not sent. |
| `origin`      | `string`                                                                                                                | Flights  | Departure airport IATA codes, comma-separated for alternatives.                                                                                                             |
| `destination` | `string`                                                                                                                | Flights  | Arrival airport IATA codes, comma-separated for alternatives.                                                                                                               |
| `depart`      | `string`                                                                                                                | Flights  | Outbound date, `YYYY-MM-DD`.                                                                                                                                                |
| `return`      | `string`                                                                                                                | No       | Return date, `YYYY-MM-DD`; makes the flight search a round trip.                                                                                                            |
| `checkin`     | `string`                                                                                                                | Hotels   | Check-in date, `YYYY-MM-DD`.                                                                                                                                                |
| `checkout`    | `string`                                                                                                                | Hotels   | Check-out date, `YYYY-MM-DD`.                                                                                                                                               |
| `guests`      | `number`                                                                                                                | No       | Adult travelers (flights, backend default 1) or adult guests (hotels, backend default 2).                                                                                   |
| `limit`       | `number`                                                                                                                | No       | Maximum results, default 10. Search kinds cap at 20.                                                                                                                        |
| `entity_type` | `"people" \| "companies"`                                                                                               | No       | Entity kind for `entities`; default `companies`.                                                                                                                            |
| `provider`    | `"auto" \| "parallel" \| "serpapi"`                                                                                     | No       | Backend for this call. A named backend that does not serve the kind or has no key fails instead of substituting.                                                            |

## Outputs

- Single-shot result.
- `content[0].text`: a header `<Backend> · <kind> · N results`, then `Note:` lines for backends that failed before the answering one and `Warning:` lines from the backend, then one numbered block per item: title with price, rating and review count; URL; address and phone; coordinates; times; description (truncated to 280 characters); `source:`.
- `details: LookupToolDetails`: `{ response: LookupResponse; failures?: { provider, message }[] }`.
- `LookupItem`: `{ title, url, description?, price?, currency?, rating?, reviews?, address?, lat?, lng?, phone?, times?, source }`. `rating` is a number out of 5 or a tier such as `great`. `source` names who offers the item (merchant, airline, seller, image page) and falls back to the backend.

## Flow

1. `LookupTool.execute()` resolves the session auth storage and `providers.lookup`, then calls `runLookup()`.
2. With `provider` set (not `auto`), the backend must serve `kind` and report a credential; otherwise the call fails naming the backends that serve the kind or the credential to set.
3. Otherwise the per-kind order in `LOOKUP_DEFAULT_ORDER` is used, with `providers.lookup` moved first when it serves the kind. A query whose syntax only some backends interpret (`LookupBackend.ownsQuery`: SerpApi for `place_id:<id>` places and `site:amazon.<tld>` shopping) is tried on those backends alone, never on one that would search its literal text. Unconfigured backends are skipped; a failing backend falls through to the next and appears as a `Note:` line.
4. The Parallel backend validates the fields its kind requires, POSTs to the matching endpoint with `x-api-key` through the shared credential retry (`withAuth`), and normalizes the payload.

| Kind       | Parallel endpoint                    | Required fields                                |
| ---------- | ------------------------------------ | ---------------------------------------------- |
| `places`   | `POST /v1/places/search`             | `query`                                        |
| `shopping` | `POST /v1/shopping/search`           | `query`                                        |
| `flights`  | `POST /v1/flights/search`            | `origin`, `destination`, `depart`              |
| `hotels`   | `POST /v1/hotels/search`             | `location` (or `query`), `checkin`, `checkout` |
| `images`   | `POST /v1/images/search`             | `query`                                        |
| `entities` | `POST /v1beta/findall/entity-search` | `query`                                        |

The SerpApi backend (`SERPAPI_API_KEY` or `/login serpapi`) sends one GET to `https://serpapi.com/search.json` per lookup, with a `json_restrictor` naming the fields it reads. Error messages have the key removed. `auto` tries it after Parallel for places, shopping, flights, hotels and images, and alone for jobs, events, news and trends; it does not serve `entities`.

| Kind       | SerpApi engine                                                                                                                     | Required fields                              |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `places`   | `google_maps`; `google_maps_reviews` for `place_id:<id>`/`data_id:<id>`                                                            | `query`                                      |
| `shopping` | `google_shopping`; `amazon` for a `site:amazon.<tld>` query                                                                        | `query`                                      |
| `flights`  | `google_flights` (`type` 1 with `return`, else 2; prices in USD; a round trip lists outbound flights only, with a `Warning:` line) | `origin`, `destination` (IATA), `depart`     |
| `hotels`   | `google_hotels` (prices per night in USD)                                                                                          | `query` or `location`, `checkin`, `checkout` |
| `images`   | `google_images`                                                                                                                    | `query`                                      |
| `jobs`     | `google_jobs` (`location` as SerpApi `location`)                                                                                   | `query`                                      |
| `events`   | `google_events` (`location` appended as "in <location>")                                                                           | `query`                                      |
| `news`     | `google_news` (stories flattened)                                                                                                  | `query`                                      |
| `trends`   | `google_trends` `TIMESERIES`, newest point first; `location` as a country code                                                     | `query` (up to five comma-separated terms)   |

## Side Effects

- Network: one request per tried backend. Parallel bills each call against the account of the configured key; each SerpApi lookup spends one search of the plan.

## Limits & Caps

- `limit` defaults to 10; search kinds send at most 20 as `advanced_settings.max_results`. Entity search sends `match_limit` within 5..1000 and trims the reply to `limit`.
- Each backend call has a 90 s hard timeout.
- Flight prices are in USD (the backend default).

## Errors

- No configured backend for the kind: `No lookup backend for "<kind>" is configured: set PARALLEL_API_KEY (Parallel) or SERPAPI_API_KEY (or /login serpapi) (SerpApi).`
- A query only SerpApi interprets without a SerpApi key: `This <kind> query needs SerpApi, which is not configured: set SERPAPI_API_KEY (or /login serpapi) (SerpApi).`
- Missing or malformed required field: `lookup kind "<kind>" needs \`<field>\` (…)`or`\`<field>\` must be a YYYY-MM-DD date`.
- Backend HTTP errors surface as `Parallel API error (<status>): <detail>` or `SerpApi error (<status>): <detail>`; an exhausted SerpApi plan reports `serpapi: monthly search quota exhausted`. When only one backend was tried, its `LookupError` (with `status`) is thrown unchanged.

## Notes

- Disabled by default; enable with `lookup.enabled: true`. The tool is read-only and allowed in read-only subagents.
