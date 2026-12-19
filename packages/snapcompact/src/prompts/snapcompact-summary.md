{% if archiveFirst %}Resume prior conversation. Earlier turns archived under HISTORY, oldest→newest. A part labeled as HISTORY's opening part, when present, comes before this note; the rest follows the HISTORY heading below. Read HISTORY fully; continue the live conversation following it.{% else %}Resume prior conversation. Earlier turns archived under HISTORY below, oldest→newest. Read HISTORY fully; continue the live conversation following it.{% endif %}

Archived transcript scopes:
{% if includeThinking %}- `¶user:`, `¶think:`, `¶ai:`, `¶call:`: user, assistant reasoning, assistant reply, tool call.
{% else %}- `¶user:`, `¶ai:`, `¶call:`: user, assistant reply, tool call.
{% endif %}
- Unprefixed following lines: current scope. Consecutive same-kind blocks omit repeated prefix.
- Tool call: `¶call:name(args)//intent`; trailing `//intent` optional. `<out>…</out>`: tool output.

Reading HISTORY:
- Plain text: verbatim transcript; rely on it exactly.
{% if frameCount %}- Some middle sections: images, not text. Each image: one page of that transcript, in reading order between marked delimiters. Solid black cell: newline; runs of spaces collapse to one.
{% if docColumns %}  - Frame: two side-by-side columns, each {% for grid in grids %}{{ grid.cols }} characters wide, up to {{ grid.rows }} rows tall{% if not loop.last %}, or {% endif %}{% endfor %}; read left top→bottom, then right.
{% else %}  - Frame: one grid {% for grid in grids %}{{ grid.cols }} characters wide, up to {{ grid.rows }} rows tall{% if not loop.last %}, or {% endif %}{% endfor %}; read left→right, top→bottom. No word wrap; words may break across rows.
{% endif %}{% if sentenceInk %}  - Ink: six colors, one per sentence.
{% endif %}{% if stopwordDimmed %}  - Function words: dim gray; content words: full ink.
{% endif %}{% if lineRepeated %}  - Each line printed twice (white, then pale-yellow band); copies identical.
{% endif %}{% endif %}
{% if includedPreviousSummary %}- HISTORY opens with a condensed digest of still-older context predating archived turns.
{% endif %}{% if truncatedChars %}- About {{truncatedChars}} characters of older middle history dropped to fit archive budget.
{% endif %}- If an exact earlier detail matters and a section is unclear, re-derive from workspace (re-read files, re-run commands), rather than guess.

{# viewWithoutFrames (snapcompact.ts) reads this FILES section back out of a rendered summary, and viewSummary tells this template's summaries from others by their closing HISTORY heading: keep FILES_SECTION_HEAD and HISTORY_SECTION_HEAD in step with these headings. #}
{% if files %}
FILES
===================
{{files}}
{% endif %}
HISTORY
===================
