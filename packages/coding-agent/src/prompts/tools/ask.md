Ask the user to fill in one HTML form; blocks until they submit or cancel unless `async: true`.

Ask only for materially different tradeoffs the user must decide.
Default: act using code/config/docs/history and conventions.
Several viable choices: pick conservative/standard, proceed, state choice.

<instruction>
- `html`: one <form> of plain semantic HTML, rendered natively in the user's terminal.
  - NEVER <script>, <style>, style=, or buttons (<button>, type="submit"): the UI supplies Submit and Cancel.
- Every control needs a name; the submitted form data arrives as JSON `{"name": value}`.
- One-of: `<input type="radio">`; many-of: type="checkbox"; long lists: <select>.
  - One question = one `name`: every option repeats it with its own `value` (`name="store" value="sqlite"`, `name="store" value="redis"`). A different `name` per option makes each option a group of its own and submits two answers; ask refuses a <fieldset> that does that.
- Wrap each control in a <label>; group a question in a <fieldset> with a <legend>, or put it in a <p> right before the group.
- Radio and checkbox groups automatically get an "Other" free-text answer. NEVER add your own "Other" option or a text field for it.
- Preselect your recommendation with checked/selected/value: those values are submitted if the user does not answer in time.
- Context the user needs to decide (findings, tradeoffs, diffs, drafts) goes inside the form: <p>, <ul>, <table>, <pre>.
- Keep forms short: a few questions, 2–5 options each; ask follow-ups in a later call.
- Answer values:
  - radio group or <select> → the chosen value
  - checkbox group (shared name) or <select multiple> → an array
  - lone checkbox or radio group left unchecked → omitted
  - type="number" → a number; text fields → their text
  - automatic "Other" text → the radio's value, or an extra checkbox array entry
- Free input: `<input type="text|number|date|email|url">`, <textarea>; placeholder, min/max, pattern, required are hints: broken answers get flagged, never blocked, so answers MAY break them.
- Pictures: `<img src="…" alt="…">`, inline <svg> and `<pre class="mermaid">` diagrams (one statement per line), as their own blocks.
  - `src`: an http(s) URL, a data: URI, or a file path relative to the working directory.
  - Inside a <label> an image shows only its alt.
- Rapid-fire yes/no (triage findings, pick designs): `<booldeck>` of `<card name="…">`s; the user swipes each card right (yes) or left (no), or skips it, and MAY add a note to any card.
  - Card = its question as text (first <p> or heading) + OPTIONAL picture and context.
  - Answers: `true`/`false` per card name; skipped cards omitted; notes listed apart, each under its card's verdict.
  - `<booldeck yes="Fix" no="Ignore">` relabels both sides.
  - A form with <booldeck> holds only cards: no other controls.
- `async: true`: returns immediately with a `proc://<id>` handle while the form opens non-blockingly; answers arrive automatically on submit (Cancel settles only the ask without aborting the turn). Continue unblocked work, or end your turn when only async asks remain. Cancel an unanswered async ask with `write proc://<id>/kill`.
- `timeout`: optional auto-submit timeout in seconds (`async: true` has no default auto-timeout unless `timeout` is given).
- `title`: optional short heading shown on the form card.
- Example, a choice with context and a number:
```html
<form>
  <p>Sessions live in memory and are lost on restart.</p>
  <fieldset>
    <legend>Session store</legend>
    <label><input type="radio" name="store" value="sqlite" checked> SQLite: one file, no new service</label>
    <label><input type="radio" name="store" value="redis"> Redis: shared across instances, needs ops</label>
  </fieldset>
  <label>Session lifetime (days) <input type="number" name="ttl_days" value="30" min="1"></label>
</form>
```
- Example, a deck:
```html
<form>
  <p>Which findings should I fix?</p>
  <booldeck yes="Fix" no="Ignore">
    <card name="n_plus_one">
      <pre class="mermaid">flowchart LR
  orders --> q1
  orders --> q2</pre>
      <p>N+1 queries in /orders</p>
    </card>
    <card name="stale_badge"><img src="shots/badge.png" alt="Badge after logout"><p>Badge count lags after logout</p></card>
  </booldeck>
</form>
```
</instruction>
