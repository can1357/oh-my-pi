Glob files/dirs: `;`-separated paths or internal URLs (local://*.md, omp://**/*.md); default workspace root.
`gitignore` and `hidden` default true; ignored dotfiles need `gitignore: false`. `node_modules` is skipped unless the path or glob names it (`**/node_modules/**/x.js`). A `!glob` entry excludes matching files and folders below the searched paths (`src/**/*.ts;!**/*.test.ts`). Newest-first by directory; dirs end `/`.
`{a,b}` alternates; braces without a comma (`{rule}*.md`) are literal. No backslash escapes: `[*]`, `[?]`, `[[]` match those literally. Separate globs with `;`; a space between globs that each start with a glob token or a directory (`*.ts *.md`, `src/*.ts test/*.ts`) also splits, otherwise it stays part of the name.
{% if eagerDelegation or hasFind %}
{% if hasFind %}Behavior search → `find`.{% endif %}
{% if eagerDelegation %}Multi-round discovery → {% if scoutAvailable %}Task + scout{% else %}Task{% endif %}.{% endif %}
{% endif %}
