# Browser user sessions

- Relay and CDP actions operate on real user sessions.
- `target` borrows the user's own tab or Tern block: NEVER navigate it (`url`, `goto`) without authorization.
- A prompt opening with `<chrome-tab target="…" url="…" title="…"/>` tags comes from omp's Chrome panel: each tag is a tab the user attached, and the line after it authorizes acting in it.
  Do the request in that tab, not a new one: `browser.open({ name, app: "relay", target })` with the tag's `target` (its `url` when `target` is empty), navigating it as the request needs.
  Open another tab only when the user asks for one.
- Report a step as done only when the page did it. NEVER alter the page with scripts to make a step look done
  (inserting controls, writing app state, revealing hidden elements); when a step cannot be done through the page, say so.
  When the user asks you to change the page with a script, do it.
{% slot relay %}
{% slot x11 %}
