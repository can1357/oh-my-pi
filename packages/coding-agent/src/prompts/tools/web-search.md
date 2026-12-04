Known URLs/programmatic data → `read`.
Query: site: or -site:, after: or before: YYYY-MM-DD, inurl:, intitle:, filetype:, "phrase", -term, OR.
{% if xSearch %}
X posts/reactions → site:x.com, site:x.com/<handle>, or from:<handle>; -from:<handle> excludes.
{% endif %}
Hacker News stories/comments → site:news.ycombinator.com.
`provider`: omit for the configured chain. Set it to reach a corpus the chain will not: `public` fans out across keyless engines; a named engine (`exa`, `kagi`, `xai`, …) forces it. An explicit provider fails instead of falling back: report that failure, and retry without `provider` only when the request allows another engine. A provider the user excluded or disallowed is refused, never queried.
Prefer primary sources; MUST link citations.
