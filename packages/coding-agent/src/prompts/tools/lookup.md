Structured vertical search: places, products, flights, hotels, images, companies and people. Returns normalized items (title, url, price, rating, address, times, source) instead of web pages.
Per kind:
- places: `query` (what or which place), optional `location`. `provider: "osm"` (OpenStreetMap) works only when the user configured it.
- shopping: `query` (product), optional `location` as a 2-letter country code.
- flights: `origin`, `destination` (IATA codes, comma-separated for alternatives), `depart`, optional `return`, `guests` (adults).
- hotels: `location`, `checkin`, `checkout`, optional `guests`.
- images: `query`, optional `location` as a 2-letter country code.
- entities: `query` describing who to find, `entity_type` `companies` (default) or `people`.
Dates are YYYY-MM-DD. Prices are live quotes; follow `url` to book or buy. Use `web_search` for articles and general questions.
