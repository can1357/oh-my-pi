Structured vertical search: places and their reviews, products, flights, hotels, images, companies and people, jobs, events, news and search trends. Returns normalized items (title, url, price, rating, address, times, source) instead of web pages.
Per kind:
- places: `query` (what or which place), optional `location`. `query` `place_id:<id>` (the id a place result lists) returns that place's reviews.
- shopping: `query` (product), optional `location` as a 2-letter country code. Add `site:amazon.<tld>` to `query` (e.g. `usb-c hub site:amazon.de`) to search that Amazon store.
- flights: `origin`, `destination` (IATA codes, comma-separated for alternatives), `depart`, optional `return`, `guests` (adults).
- hotels: `location`, `checkin`, `checkout`, optional `guests`.
- images: `query`, optional `location` as a 2-letter country code.
- entities: `query` describing who to find, `entity_type` `companies` (default) or `people`.
- jobs: `query` (role or skill), optional `location`.
- events: `query` (event type or name), optional `location` (city).
- news: `query` (topic), optional `location` as a 2-letter country code.
- trends: `query` as up to five comma-separated terms, optional `location` as a 2-letter country code; returns interest over time, newest first.
Reviews, Amazon, jobs, events, news and trends need the SerpApi backend.
Dates are YYYY-MM-DD. Prices are live quotes; follow `url` to book or buy. Use `web_search` for general questions and reading pages.
