# lookup

> Run one structured vertical search (places, shopping, flights, hotels, images, entities) and return normalized items with prices, ratings, addresses, times and links.

## Source

- Entry: `packages/coding-agent/src/tools/lookup.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/lookup.md`
- Key collaborators:
   - `packages/coding-agent/src/web/lookup/index.ts`: backend registry, per-kind automatic order, selection and fallback.
   - `packages/coding-agent/src/web/lookup/types.ts`: `LookupQuery`, `LookupItem`, `LookupResponse`, `LookupBackend`, `LookupError`.
   - `packages/coding-agent/src/web/lookup/providers/parallel.ts`: Parallel Places, Shopping, Flights, Hotels, Images and FindAll entity search.
   - `packages/coding-agent/src/web/lookup/providers/osm.ts`: keyless OpenStreetMap places through Nominatim, with an Overpass tag search fallback.
   - `packages/coding-agent/src/web/parallel.ts`: shared Parallel error and JSON parsing.
   - `packages/coding-agent/src/web/settings.ts`: `providers.lookup`.
   - `packages/coding-agent/src/tools/settings.ts`: `lookup.enabled`.

## Inputs

| Field         | Type                                                                                                                    | Required | Description                                                                                                                                                                 |
| ------------- | ----------------------------------------------------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`        | `"places" \| "shopping" \| "flights" \| "hotels" \| "images" \| "entities" \| "jobs" \| "events" \| "news" \| "trends"` | Yes      | Vertical to search. A kind no configured backend serves fails with the list of served kinds.                                                                                |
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
| `provider`    | `"auto" \| "parallel" \| "osm"`                                                                                         | No       | Backend for this call. A named backend that does not serve the kind or has no key fails instead of substituting.                                                            |

## Outputs

- Single-shot result.
- `content[0].text`: a header `<Backend> · <kind> · N results`, then `Note:` lines for backends that failed before the answering one and `Warning:` lines from the backend, then one numbered block per item: title with price, rating and review count; URL; address and phone; coordinates; times; description (truncated to 280 characters); `source:`.
- `details: LookupToolDetails`: `{ response: LookupResponse; failures?: { provider, message }[] }`.
- `LookupItem`: `{ title, url, description?, price?, currency?, rating?, reviews?, address?, lat?, lng?, phone?, times?, source }`. `rating` is a number out of 5 or a tier such as `great`. `source` names who offers the item (merchant, airline, seller, image page) and falls back to the backend.

## Flow

1. `LookupTool.execute()` resolves the session auth storage and `providers.lookup`, then calls `runLookup()`.
2. With `provider` set (not `auto`), the backend must serve `kind` and report a credential; otherwise the call fails naming the backends that serve the kind or the credential to set.
3. Otherwise the per-kind order in `LOOKUP_DEFAULT_ORDER` is used, with `providers.lookup` moved first when it serves the kind. Unconfigured backends are skipped; a failing backend falls through to the next and appears as a `Note:` line.
4. The Parallel backend validates the fields its kind requires, POSTs to the matching endpoint with `x-api-key` through the shared credential retry (`withAuth`), and normalizes the payload.

| Kind       | Parallel endpoint                    | Required fields                                |
| ---------- | ------------------------------------ | ---------------------------------------------- |
| `places`   | `POST /v1/places/search`             | `query`                                        |
| `shopping` | `POST /v1/shopping/search`           | `query`                                        |
| `flights`  | `POST /v1/flights/search`            | `origin`, `destination`, `depart`              |
| `hotels`   | `POST /v1/hotels/search`             | `location` (or `query`), `checkin`, `checkout` |
| `images`   | `POST /v1/images/search`             | `query`                                        |
| `entities` | `POST /v1beta/findall/entity-search` | `query`                                        |

5. The OpenStreetMap backend (`osm`, places only, keyless) runs after Parallel in the automatic order when `NOMINATIM_URL` names a self-hosted (or otherwise authorized) Nominatim, so it answers places when no `PARALLEL_API_KEY` is set or Parallel fails. The public instance at `nominatim.openstreetmap.org` is used only when `providers.lookup` is set to `osm`: its [usage policy](https://operations.osmfoundation.org/policies/nominatim/) caps traffic per application and excludes built-in generic place search, so `auto` never sends queries to it. With a `location` it geocodes it with Nominatim, then searches `query` inside the location's bounding box (`viewbox`, `bounded=1`), widened to at least 0.02° (1–2 km) per side around its centre so an address or a single POI searches its surroundings; Nominatim matches special phrases such as "cafe" or "pharmacy" to OSM tags and other words to names. When that finds nothing and the box spans at most one degree, an Overpass query looks for the words in `name`, `brand`, and category tags (`amenity`, `shop`, `cuisine`, …) within the box. Without a `location` it runs one Nominatim search for `query`. Items link the OSM object page (a map link at the coordinates for hits without an OSM object, such as postcodes) and carry the address, coordinates, phone, `opening_hours` as `times`, and the category and website as description; `source` is `OpenStreetMap`.

## Side Effects

- Network: one request per tried backend; OpenStreetMap places with a `location` makes two Nominatim requests and, when they find nothing, one Overpass request. Parallel bills each call against the account of the configured key.
- OpenStreetMap: requests to the public Nominatim instance are spaced 1.1 s apart within one process and send omp's user agent (`omp/<version>`); this does not coordinate across processes or machines. Nominatim and Overpass replies are cached in memory for an hour, separately per caller-supplied `fetch` transport. `OVERPASS_URL` replaces the public Overpass server.

## Limits & Caps

- `limit` defaults to 10; search kinds send at most 20 as `advanced_settings.max_results`. Entity search sends `match_limit` within 5..1000 and trims the reply to `limit`.
- Each backend call has a 90 s hard timeout; for OpenStreetMap it covers geocoding, the bounded search, and Overpass together.
- OpenStreetMap returns at most 40 places (Nominatim's cap); the public Overpass server is often at capacity, and its failures surface as backend errors.
- Flight prices are in USD (the backend default).

## Errors

- No backend serves the kind (`jobs`, `events`, `news`, `trends` until a backend adds them): `No lookup backend serves kind "<kind>" yet; supported kinds: …`.
- No configured backend for the kind: `No lookup backend for "<kind>" is configured: set PARALLEL_API_KEY (Parallel).` For `places` the message also names `NOMINATIM_URL` or `providers.lookup = osm` (OpenStreetMap). Naming `provider: "osm"` without either fails with `OpenStreetMap is not configured: …`.
- An Overpass reply without an `elements` array fails as `Overpass error: reply has no \`elements\` array` and is not cached.
- Missing or malformed required field: `lookup kind "<kind>" needs \`<field>\` (…)`or`\`<field>\` must be a YYYY-MM-DD date`.
- Backend HTTP errors surface as `Parallel API error (<status>): <detail>`, `OpenStreetMap Nominatim error (<status>): <detail>`, or `Overpass error (<status>): <detail>`; an unknown `location` reports `OpenStreetMap could not find the location "<location>".`

## Notes

- Disabled by default; enable with `lookup.enabled: true`. The tool is read-only and allowed in read-only subagents.
