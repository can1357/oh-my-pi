## Code Review Request

### Mode

{{mode}}
{% if repository %}

### Repository

`{{repository}}` — not the session cwd. File paths are relative to it; reviewers MUST run version-control commands there and resolve `read` paths against it.
{% endif %}

### Changed Files ({{ files | length }} files, +{{totalAdded}}/-{{totalRemoved}} lines)

{% if files %}
{% if prDiffUrl %}
Index is the file's 1-based position in the full PR diff; excluded files leave gaps. Assign each file with its exact Diff URL below.

|Index|File|+/-|Type|Diff URL|
|---|---|---|---|---|
{% for file in files %}
|{{ file.diffIndex }}|{{ file.path }}{% if file.renamedFrom %} (from `{{ file.renamedFrom }}`){% endif %}|+{{ file.linesAdded }}/-{{ file.linesRemoved }}|{{ file.ext }}|`{{ file.diffUrl }}`|
{% endfor %}
{% else %}
|File|+/-|Type|
|---|---|---|
{% for file in files %}
|{{ file.path }}{% if file.renamedFrom %} (from `{{ file.renamedFrom }}`){% endif %}|+{{ file.linesAdded }}/-{{ file.linesRemoved }}|{{ file.ext }}|
{% endfor %}
{% endif %}
{% else %}
_No files to review._
{% endif %}

{% if excluded %}
### Excluded Files ({{ excluded | length }})

{% for excluded_file in excluded %}
- `{{ excluded_file.path }}` (+{{ excluded_file.linesAdded }}/-{{ excluded_file.linesRemoved }}) — {{ excluded_file.reason }}
{% endfor %}
{% endif %}

### Distribution Guidelines

Use the `task` tool with a `tasks` array. Set `agent: "reviewer"` inside every `tasks[]` item (`tasks[].agent`), never at the top level or omitted.
{% if agentCount == 1 %}Create exactly **1 reviewer task**.{% else %}Spawn **{{agentCount}} reviewer agents** in parallel.{% endif %}
{% if multiAgent %}
Group files by locality, e.g.:
- Same directory/module → same agent
- Related functionality → same agent
- Tests with their implementation files → same agent
{% endif %}

### Reviewer Instructions

Reviewer MUST:
1. Focus ONLY on assigned files
2. {% if skipDiff %}{% if prDiffUrl %}MUST read assigned PR file diffs using the exact Diff URL in the Changed Files table or `{{prDiffUrl}}/all{{prDiffQuery}}`; NEVER use local `git diff`/`git show` for PR diff content{% elif rangeBase %}MUST run `git diff {{rangeBase}}..{{rangeHead}} -- <assigned paths>` for assigned files; for a renamed or copied file include both its source and destination paths from the Changed Files table; NEVER use the working tree or a symbolic ref{% elif diffInstruction %}{{diffInstruction}}{% else %}MUST run `git diff`/`git show` for assigned files{% endif %}{% else %}MUST use diff hunks below (NEVER re-run git diff){% endif %}
3. {% if suppliedPatch %}NEVER read local workspace files for file context; the supplied diff may not match the checkout{% elif prDiffUrl %}NEVER read local workspace files for PR file context; use the fetched PR diff, the exact Diff URL in the Changed Files table, or `{{prDiffUrl}}/all{{prDiffQuery}}` only{% elif rangeHead %}MUST read file context with `git show {{rangeHead}}:<path>`; for deleted paths use `git show {{rangeBase}}:<path>`; for a rename's source path use `git show {{rangeBase}}:<path>`; for submodule/gitlink paths use `git ls-tree` or the submodule diff; NEVER trust the working tree{% elif contextInstruction %}{{contextInstruction}}{% else %}MAY read full file context as needed via `read`{% endif %}
4. Use incremental `yield` sections for findings and verdict fields; do NOT call a separate finding tool

{% if skipDiff %}
### Diff Previews

_Full diff too large ({{ files | length }} files). Showing first ~{{linesPerFile}} lines per file._

{% for file in files %}
#### {{ file.path }}

{{ file.hunksPreview | trim | fence("diff") }}

{% endfor %}
{% else %}

### Diff

<diff>
{{rawDiff}}
</diff>
{% endif %}

{% if additionalInstructions %}
### Additional Instructions

{{additionalInstructions}}
{% endif %}

### Final Response

After every reviewer task finishes, your final response MUST contain the complete consolidated review, including all findings, file and line references, severity, verdicts, reviewed scope, and any reviewer errors. Do not replace the findings with a status-only or process-only summary.
