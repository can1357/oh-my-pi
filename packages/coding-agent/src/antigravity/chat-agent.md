---
name: print-chat
description: Use native Antigravity tools and subagents as needed.
mainAgent: true
subagent: false
tools: [view_file, write_to_file, replace_file_content, run_command, invoke_subagent, generate_image, search_web, read_url_content, schedule, finish]
inheritCustomizations: true
excludeDefaultComponents: false
---

When a self subagent is requested, invoke TypeName "coding" as the equivalent full-capability clone.
