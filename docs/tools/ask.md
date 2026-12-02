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
- Option notes: in the interactive form, `n` (`app.ask.note`) adds a note to an option; notes on chosen options follow the JSON under `Option notes:` and are in `details.notes` (`{ name, question, option, value, text }[]`). The fallback, collab guests and ACP collect no notes.
- Card notes: in Tern, click the pencil beneath the current card; in the terminal, press `Alt+N` (`n` still votes no). Swiping or clicking a verdict in Tern saves an open note with that card. Undo brings the card back with its note. Saved notes go under `Card notes:` even for skipped or undecided cards; the verdict JSON is unchanged.
- Editing notes: both kinds share the same editor in the terminal and Tern. The submit key (Enter by default) saves; the cancel key (Escape by default) keeps the previous saved note and discards edits. Saving blank removes the note. With Vim enabled, Escape leaves Insert or Visual mode first; Vim undo applies within the open draft. The history search key (`Ctrl+R` by default, except when Vim uses it for redo) can replace the draft with a history entry. In the terminal, `‹` and `›` indicate that earlier or later note text is offscreen.
- Note images: `acceptImages` enables both option and card note images. Paste using Ctrl+V (Alt+V on Windows), the terminal's own paste, or an image-file path. Enter waits for a paste that is still loading. Images appear as `[Image #N, WxH]` markers; deleting a marker drops its image when the note is saved. In the result, markers are renumbered across all notes. Each image follows the text block in `content`, after its source-path notice, and a text-only model with `images.describeForTextModels` on also gets its vision description. `details.notes` keeps the renumbered text but no image data.
- `details: AskToolDetails`: `{ answers: { name, question, answer }[]; notes?; timedOut? }`, one answer per named field in form order, then one per named card (`answer` is the card's side label, `""` when skipped). `question` is the field's label, else the text block right before it, else its section legend, else its name; `answer` shows option labels instead of values.
- Cancellation and headless cases throw instead of returning a structured success result. The tool does not stream updates.

## Flow

1. Registration requires `ask.enabled` and `AskTool.createIf()` requires `session.canPromptUser ?? session.hasUI` (or a headless fork advertising `ask`).
2. `execute()` requires `context.hasUI` and `context.ui`. Without them a headless fork gets a `ToolError` telling its model to put open questions in its final answer; any other session aborts the context and throws `ToolAbortError("Ask tool requires interactive mode")`.
3. The form is parsed. A form without a named control returns an error text result rather than throwing.
4. It reads `ask.timeout` (seconds; `0` disables) and disables the timeout entirely while plan mode is enabled.
5. If the session has a local UI and `ask.notify` is not `off`, it sends a terminal notification: `Waiting for input`. When `speech.enabled` is true, it speaks the field questions.
6. When the UI supplies `formDialog`, the whole form opens at once: the interactive TUI shows `HtmlFormDialog` (it validates on submit; any key resets the countdown), ACP clients with form elicitation get one elicitation with a property per field, and RPC hosts get one `form` request carrying the HTML without opt-in. In Tern, a form with two or more top-level `<fieldset>`s shows one tab per fieldset plus a Review tab; a field outside the fieldsets gets a tab of its own, with the context before it. Question tabs end in a Hide/Cancel/Next bar and Submit lives only on Review. Each tab's content scrolls above that bar, which stays in view, and `app.ask.hide` (`Alt+H`) or Hide collapses the form to one row.
   A form with a `<booldeck>` deck opens as a swipe deck instead: one card on top of the stack, decided right (yes), left (no) or up (skip). The TUI draws the deck as 3D cards rasterized into characters (pictures as coloured characters on the face): the deck deals its top card askew and it settles, a decided card rolls and turns off its side stamped with its verdict while the next one rises, and an undone one flies back; letters move whole with the card, breaking across rows while it is tilted. It also shows what the last card got, a pip per card and the keys (`←`/`h`/`n` no, `→`/`l`/`y` yes, `↑`/`k`/`s` skip, `↓`/`j`/`Backspace`/`u` undo; `Enter` sends once every card is decided; a held key decides one card). Tern draws Tinder-style cards the pointer throws (`actions.swipe`), stamps, and round undo/no/skip/yes buttons; Submit sends the cards decided so far. ACP asks each card as an optional boolean; RPC hosts answer each card with a boolean.
7. Otherwise (extension UIs without `formDialog`) it walks named fields in order, then each named card as one `select` of its two sides and `Skip` (the first card's title carries the form's text). Each prompt's title is the form text around its field (section legends and the paragraphs, lists, `<pre>` blocks and tables since the previous field, text between its own options, and for the last field the text after it, as plain text separated by blank lines) followed by the field's question:
   - radio group / single select: one `select`, opening on the preselected option
   - checkbox group / lone checkbox / multi-select: a checkbox `select` loop with a `Done selecting` row (hidden while a required group has nothing checked)
   - empty single-line input: `input` with the placeholder
   - textarea or prefilled input: `editor` with the current text
   - text answers are re-asked with the validation error until valid
8. The local countdown restarts on keys, pointer actions and note edits (including images and history picks). A timeout submits the current answers and saved notes, not unsaved note edits. Interrupting the local dialog preserves the same saved notes with its partial answers. In the fallback, unanswered fields keep their defaults and a checkbox group keeps what was checked so far. `details.timedOut` is set on timeout.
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
- `AskTool.concurrency = "exclusive"`: the tool runs alone in its tool batch because the dialog surface is shared.
- A `<booldeck>` form holds only cards (hidden inputs aside); a deck beside other named controls, a card without a `name`, or two cards sharing one returns an error text result naming each problem, before anything is shown.
- Pictures load in the background while the form is open: at most 10 MiB each, remote ones within 10 s; PNG, JPEG, GIF, WebP and SVG. One that fails shows its `alt` and the reason. Only the interactive TUI/Tern form draws them; the fallback prompts and ACP show none.

## Errors

- Missing interactive UI: throws `ToolAbortError("Ask tool requires interactive mode")`.
- User cancels: throws `ToolAbortError("Ask tool was cancelled by the user")`.
- Abort signal during input: converted to `ToolAbortError("Ask input was cancelled")`.
- No named control: text error result, `details.answers` empty.

## Notes

- `/tree` re-answer recovers the original `html` from the persisted `ask` call and reopens the form to create a sibling answer branch; calls without an `html` string (legacy `questions` sessions) fall back to a plain leaf move.
- Extensions keep `ui.askDialog` (questions-based) for their own prompts; only the tool uses forms.
