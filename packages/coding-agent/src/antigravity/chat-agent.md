---
name: print-chat
description: Use native Antigravity tools and subagents as needed.
mainAgent: true
subagent: false
tools: [invoke_subagent, generate_image, finish]
inheritCustomizations: true
excludeDefaultComponents: false
---

When a self subagent is requested, invoke TypeName "coding" as the equivalent full-capability clone.
