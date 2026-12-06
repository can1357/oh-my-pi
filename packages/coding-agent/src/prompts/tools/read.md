Use `read` for static web; browser only if needed.

Put line ranges in `path`, never a separate range/offset/limit parameter:
- `{"path":"notes.txt:450-455"}` reads lines 450-455; `{"path":"notes.txt:-5"}` reads the last 5.
- Include the selector on every ranged call; repeating a bare path does not advance through the file.

Path suffixes:
- :50 line 50; :50- from line 50 on; :50-200 inclusive; :50+150 counts lines; :-60 last 60.
- Commas join ranges (:5-16,960-973) or individual lines (:19,59).
- A single non-raw range also shows 1 line before and 3 after (:50-80 shows 49-83).
{% if HAS_LINE_NUMBERS %}
- Line selectors never fold; non-raw reads (comma lists too) may add a cut block's open/close line past a `…` row; only :raw returns exactly the selection.
{% else %}
- Line selectors never fold: each range returns contiguous verbatim lines, comma lists split by a `…` row; only :raw returns exactly the selection.
{% endif %}
{% if IS_HL_MODE %}
- :raw verbatim without anchors/prefixes (skips folding and the display-width limit); combine :2-4:raw or :raw:2-4 for exactly those lines.
{% elif HAS_LINE_NUMBERS %}
- :raw verbatim without line prefixes (skips folding and the display-width limit); combine :2-4:raw or :raw:2-4 for exactly those lines.
{% else %}
- :raw verbatim (skips folding and the display-width limit); combine :2-4:raw or :raw:2-4 for exactly those lines.
{% endif %}

Sources:
{% if SUMMARY_MIN_LINES is defined %}
- Code over {{SUMMARY_MIN_LINES}} lines, read bare: outline with `…` folds; re-read ONLY footer-named ranges, NEVER guess `..`/`…`. Shorter files: verbatim.
{% endif %}
{% if IS_HL_MODE %}
- Selected file: `[foo.ts#1A2B]` snapshot+lines. Copy `[FILENAME#TAG]` for anchored edits; NEVER invent tag.
{% endif %}
- Directory: complete root; child listings cap at 12 (`… N more`), read child; page via :N-M/:-N.
- URLs: reader text/markdown, :raw original HTML; bare host:port needs trailing slash.
- PDF/DOCX/PPTX/XLSX/EPUB: extracted text; notebooks: editable cells; images: decoded inline.
- Also, with selectors in help://read/sources (read it before first use):
  - SQLite, archives (ZIP, TAR, 7z, RAR and more), JSON/JSONL by jq filter, executable metadata, video, SVG as image, merge conflicts.
