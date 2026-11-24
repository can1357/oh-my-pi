# ask

> Asks the interactive user to fill in one HTML form and returns the submitted form data.

## Source

- Entry: `packages/coding-agent/src/tools/ask.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/ask.md`
- Key collaborators:
   - `packages/coding-agent/src/tools/html-form/parse.ts` — `parseHtmlForm`: sections, fields, hidden inputs
   - `packages/coding-agent/src/tools/html-form/data.ts` — form data shape, defaults, field questions, validation
   - `packages/coding-agent/src/ui/forms/html-form/html-form.tsx` — `HtmlFormDialog`, the interactive form
   - `packages/coding-agent/src/ui/forms/html-form/swipe-deck.tsx` — `SwipeDeckDialog`, a `<booldeck>` deck card by card
   - `packages/coding-agent/src/modes/settings.ts` — `ask.timeout` / `ask.notify` defaults
   - `packages/coding-agent/src/ui/tools/ask.tsx` — call/result rendering

## Inputs

| Field  | Type     | Required | Description                                                                    |
| ------ | -------- | -------- | ------------------------------------------------------------------------------ |
| `html` | `string` | Yes      | One HTML `<form>`. Content outside the first `<form>` is ignored when present. |

The form is plain semantic HTML. Controls: `<input type="radio">` (one-of), `type="checkbox"` (many-of when several share a name, a yes/no flag alone), `<select>` / `<select multiple>`, text-like inputs (`text`, `number`, `range`, `date`, `email`, `url`, …), `<textarea>`, and `type="hidden"`. `checked`, `selected` and `value` preselect answers; `required`, `min`/`max`, `minlength`/`maxlength` and `pattern` are enforced. Context renders from `<p>`, headings, lists, `<pre>`, `<table>`, and `<fieldset>`/`<legend>` groups. Pictures render from `<img src>` (an http(s) URL, a `data:` URI, a `file:` URL, or a path resolved against the session's working directory) and inline `<svg>`; an image inside a `<label>` contributes only its `alt` text. `<pre class="mermaid">` (or `<pre><code class="language-mermaid">`) draws as a Mermaid diagram (terminal art in the TUI). `<script>`, `<style>` and buttons are dropped.

A `<booldeck>` deck asks rapid-fire yes/no questions, one `<card name>` each. A card holds content only (pictures, diagrams, text, lists, code, tables; controls inside it are dropped); its first text block is its question, else its first picture's `alt`, else its name. `yes`/`no` attributes on `<booldeck>` relabel both sides of every card, on a `<card>` that card's. Several decks merge into one; text outside the deck shows above it.

## Outputs

- Single-shot result.
- `content[0].text`:
   - submit: `User answers:` followed by the form data as indented JSON
   - timeout: `No answer before the timeout; submitted the form's current values:` followed by the JSON
- Form data (`HtmlFormData`): keyed by control `name`. A `<booldeck>` card gives `true` (swiped right / yes) or `false` (left / no) and is omitted when skipped. A radio group or single `<select>` gives the chosen `value` (omitted when none); a checkbox group or `<select multiple>` gives an array; a lone checkbox gives its `value` when checked, else is omitted; `number`/`range` inputs give a number when the text parses; other text fields give their text; hidden inputs pass through. Disabled options and unnamed controls never appear.
- "Other" answers: every radio group and checkbox group of two or more options (not `<select>`) whose options include none labelled "Other…" gets a UI-supplied free-text "Other" answer (`ChoiceField.other`). The trimmed text is a radio group's value (`"db": "MySQL 8"`) or is appended to a checkbox group's array (`["ci", "terraform"]`); blank text is no answer. The fallback adds an `Other (type your own)` row that opens `input`; collab guests get the same row with an editor; ACP adds an optional `<name>_other` string property.
- Option notes: press `n` (`Alt+N` in a dropdown) on the highlighted option, or in Tern click **＋ Add note** or the saved note under an option. Its editor opens in place without choosing the option. `Shift+Enter` starts a new line. Press `Enter` or click away to save; a blank note is removed. `Escape` discards the edit. Clicking another option’s note saves this one and opens the other. In a swipe deck, `↑` adds a note to a card.
- Notes follow the JSON under `Option notes:` and are in `details.notes` (`{ name, question, option, value?, unchosen?, text }[]`). A note on an unchosen option carries `unchosen: true` and no value, and reads `(not chosen)`. A card's note carries its side label and `true`/`false`, or `Skip` and no value when skipped. The fallback, collab guests and ACP collect no notes.
- Pasted images: paste from the clipboard or paste an image-file path into a text field, an Other answer or an option note. Password fields do not accept images. Tern and the TUI display each attachment as the composer’s colored image icon and number. Arrow keys move across the whole chip; deleting it removes the image. Escape discards unsaved changes to an option note. On submission the tool writes `[Image #N, WxH]` references into the answer text and sends the corresponding images as separate content blocks. Text-only models also receive descriptions when `images.describeForTextModels` is enabled.
- `details: AskToolDetails`: `{ answers: { name, question, answer }[]; notes?; timedOut? }`, one answer per named field in form order, then one per named card (`answer` is the card's side label, `""` when skipped). `question` is the field's label, else the text block right before it, else its section legend, else its name; `answer` shows option labels instead of values.
- Cancellation and headless cases throw instead of returning a structured success result. The tool does not stream updates.

## Flow

1. Registration requires `ask.enabled` and `AskTool.createIf()` requires `session.canPromptUser ?? session.hasUI` (or a headless fork advertising `ask`).
2. `execute()` requires `context.hasUI` and `context.ui`. Without them a headless fork gets a `ToolError` telling its model to put open questions in its final answer; any other session aborts the context and throws `ToolAbortError("Ask tool requires interactive mode")`.
3. The form is parsed. A form without a named control returns an error text result rather than throwing.
4. It reads `ask.timeout` (seconds; `0` disables) and disables the timeout entirely while plan mode is enabled.
5. If the session has a local UI and `ask.notify` is not `off`, it sends a terminal notification: `Waiting for input`. When `speech.enabled` is true, it speaks the field questions.
6. When the UI supplies `formDialog`, the whole form opens at once: the interactive TUI shows `HtmlFormDialog` (it validates on submit; any key resets the countdown), ACP clients with form elicitation get one elicitation with a property per field, and RPC hosts get one `form` request carrying the HTML without opt-in. In Tern, a form with two or more top-level `<fieldset>`s shows one tab per fieldset plus a Review tab; a field outside the fieldsets gets a tab of its own, with the context before it. Question tabs end in a Hide/Cancel/Next bar and Submit lives only on Review. Each tab's content scrolls above that bar, which stays in view, and `app.ask.hide` (`Alt+H`) or Hide collapses the form to one row.
   A form with a `<booldeck>` deck opens as a swipe deck instead: one card on top of the stack, decided right (yes), left (no) or skipped, and noted from up; a decision moves on to the next undecided card (wrapping around), and down steps back a card. A card stepped back to keeps its verdict and note until changed, so `Enter` sends once every card has a verdict, wherever the deck stands. The TUI draws the deck as 3D cards rasterized into characters (pictures as coloured characters on the face): the deck deals its top card askew and it settles, a decided card rolls and turns off its side stamped with its verdict while the next one rises, and a card stepped back to flies back, still stamped; letters move whole with the card, breaking across rows while it is tilted. It also shows what the card before the top one got (`»` skipped, `✎` when noted), the top card's note under it, a pip per card and the keys (`←`/`h`/`n` no, `→`/`l`/`y` yes, `s` skip, `↑`/`k` note, `↓`/`j`/`Backspace`/`u` back; a held key decides one card). An open note takes the keys: `Enter` saves it (blank removes it), `Escape` keeps the saved one. Tern draws Tinder-style cards the pointer throws (`actions.swipe`, up skips), stamps, a revisited card's verdict and each card's note on its face, and round back/no/note/yes/skip buttons; the note button opens an editor under the deck with Keep/Save, and a button deciding the card saves an open note. Each pip previews its card on hover (question, text, verdict, note) and brings it on top on a click (`go:<card>`). Submit sends the cards decided so far. ACP asks each card as an optional boolean; RPC hosts answer each card with a boolean.
   Writable Collab guests that advertise `form-v2` receive the complete form; legacy guests receive field-by-field prompts without the surrounding context. All guests receive `<booldeck>` cards as field-by-field prompts because the browser form does not support decks. In a mixed room both presentations are available at once, and the terminal and guests race to answer or cancel. The host validates whole-form guest submissions against the original form and dismisses the other presentations when one wins. If the complete request exceeds the 1 MiB Collab frame limit, the host reports the size failure and capable guests can join the field-by-field flow instead.
7. Otherwise (extension UIs without `formDialog`) it walks named fields in order, then each named card as one `select` of its two sides and `Skip` (the first card's title carries the form's text). Each prompt's title is the form text around its field (section legends and the paragraphs, lists, `<pre>` blocks and tables since the previous field, text between its own options, and for the last field the text after it, as plain text separated by blank lines) followed by the field's question:
   - radio group / single select: one `select`, opening on the preselected option
   - checkbox group / lone checkbox / multi-select: a checkbox `select` loop with a `Done selecting` row (hidden while a required group has nothing checked)
   - empty single-line input: `input` with the placeholder
   - textarea or prefilled input: `editor` with the current text
   - text answers are re-asked with the validation error until valid
8. A timeout submits the form's current values: in the fallback the unanswered fields keep their defaults and a checkbox group keeps what was checked so far. `details.timedOut` is set.
9. A user cancel aborts the tool context and throws `ToolAbortError("Ask tool was cancelled by the user")`.

## Side Effects

- User-visible prompts / interactive UI
   - Uses `context.ui.formDialog(...)` when available; otherwise `context.ui.select(...)`, `input(...)` and `editor(...)`.
   - Sends a terminal notification when the session has a local UI, unless `ask.notify=off`.
   - Speaks the field questions through the vocalizer when `speech.enabled=true`.
- Session state
   - Reads plan-mode state to disable timeouts.
   - Calls `context.abort()` on headless use or user cancellation.
- Background work / cancellation
   - Wraps UI waits in `untilAborted(...)` so abort signals interrupt pending dialogs. A message the user queues closes the dialog with `ToolAbortError("Ask interrupted by message")` without aborting the turn.

## Limits & Caps

- Unknown parameters are rejected because `AskTool.strict=true`.
- `ask.timeout` defaults to `0` seconds (disabled). Plan mode always disables it.
- In the fallback, `editor` prompts (textareas, prefilled inputs) have no timeout; `select` and `input` prompts do. Prompt surfaces that report presentation/reset events start or re-arm the deadline at those events; otherwise the timer starts when the prompt is requested.
- `execute` first waits for every earlier call of its batch (`ctx.toolCall.earlierSettled`), an earlier `ask` included, because the dialog surface is shared.
- A `<booldeck>` form holds only cards (hidden inputs aside); a deck beside other named controls, a card without a `name`, or two cards sharing one returns an error text result naming each problem, before anything is shown.
- Pictures load in the background while the terminal form is open: at most 10 MiB each, remote ones within 10 s; PNG, JPEG, GIF, WebP and SVG. One that fails shows its `alt` and the reason. A Collab browser guest displays base64 PNG, JPEG, GIF and WebP data URLs. Remote images, local paths, other data formats and inline SVG show an unsupported notice. The fallback prompts and ACP show no pictures.

## Errors

- Missing interactive UI: throws `ToolAbortError("Ask tool requires interactive mode")`.
- User cancels: throws `ToolAbortError("Ask tool was cancelled by the user")`.
- Abort signal during input: converted to `ToolAbortError("Ask input was cancelled")`.
- No named control: text error result, `details.answers` empty.

## Notes

- `/tree` re-answer recovers the original `html` from the persisted `ask` call and reopens the form to create a sibling answer branch; calls without an `html` string (legacy `questions` sessions) fall back to a plain leaf move.
- Extensions keep `ui.askDialog` (questions-based) for their own prompts; only the tool uses forms.
