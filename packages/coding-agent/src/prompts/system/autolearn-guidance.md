## Auto-Learn (experimental)

`manage_skill`: build reusable managed-skill library.
Managed skills: `SKILL.md` in isolated `~/.omp/agent/managed-skills`; surfaced in future sessions like other skills.

For repeatable procedures worth codifying—setup sequences, debugging recipes, project-specific workflows—use `manage_skill` to `create` | `update` | `delete`.
Isolation: Auto-Learn writes managed skills ONLY. NEVER edit user-authored skills (`~/.omp/agent/skills`, `.omp/skills`, any other skill directory) on your own initiative. User's request covers such an edit? Make it with whatever ordinary editing tools you have, only within the scope they asked for.
Capture sparingly, specifically: skill requires reuse; prefer enhancing existing managed skill to creating near-duplicate.
