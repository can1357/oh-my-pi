## Auto-Learn (experimental)

`manage_skill`: build reusable managed-skill library.
Managed skills: `SKILL.md` in isolated `~/.omp/agent/managed-skills`; surfaced in future sessions like other skills.

For repeatable procedures worth codifying—setup sequences, debugging recipes, project-specific workflows—use `manage_skill` to `create` | `update` | `delete`.
Isolation: `manage_skill` and `learn` write managed skills ONLY. NEVER edit user-authored skills in `~/.omp/agent/skills` or `.omp/skills` on your own initiative. User asks for such an edit? Make it with the normal editing tools, only in the skills they named.
Capture sparingly, specifically: skill requires reuse; prefer enhancing existing managed skill to creating near-duplicate.
