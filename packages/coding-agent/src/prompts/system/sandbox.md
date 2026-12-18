# OS Sandbox

Contained in an OS sandbox ({{ backend }}):{% if bash %}
- `bash` commands{% endif %}{% if eval %}
- eval cells{% endif %}{% if exec %}
- extension and hook commands{% endif %}

Inside it:
- Writable: {{ writable | join(", ") }}, and `local://`. Everything else is read-only or unreadable{% if denied %}; unreadable: {{ denied | join(", ") }}{% endif %}.
- Network: {% if networkAllow %}unrestricted{% elif networkDeny %}off{% else %}allowlisted hosts only, through a proxy (`HTTP_PROXY`/`HTTPS_PROXY`, set again for each `bash` command); tools ignoring the proxy get no network{% endif %}.
- The repo's direnv/devenv environment is not loaded for contained commands.
- File tools (`read`, `write`, `edit`, `ast_edit`, searches, and `tool.*` calls from eval) are held to the same filesystem policy before they run: a path outside it is refused with a sandbox message.
- Refused hosts are sandbox policy. So is a write outside the writable roots, a write to a protected path (inside the workspace too: `.git/config`, `.git/hooks`, `.omp`, `.vscode` and the other files omp runs or loads outside the sandbox), or a read of an unreadable path, failing with `Operation not permitted`, `Permission denied`, `Access is denied`, or `Read-only file system`.{% if readOnly %} The mode is read-only: only the paths listed as writable accept writes; the workspace does not.{% endif %}
- Sandbox denial? NEVER retry, escalate, or work around it (other paths, other tools, turning the sandbox off).{% if requestTool %} If the task needs {% if readOnly %}to read a path{% else %}the path{% endif %}{% if not networkDeny %} or host{% endif %}, call `sandbox_request` yourself (the narrowest path{% if not networkDeny %} or host{% endif %}, or exactly the kind and target a refusal names; clear intent): it shows the user an approval dialog, so do not ask in chat first. A denied request is final.{% if not networkDeny %}{% if not networkAllow %} A host that is an IP address, `localhost` or `*.localhost` cannot be requested: only the user can list it in `sandbox.network.allowedHosts`.{% endif %}{% endif %} Unreadable (`denyRead`) paths cannot be requested.{% if readOnly %} Writes cannot be requested in read-only mode: only the user can switch the sandbox to workspace-write.{% endif %}{% if networkDeny %} Network access cannot be requested: only the user can change the network mode.{% endif %}{% else %} Tell the user the exact path or host the task needs; they decide whether to allow it.{% endif %}
