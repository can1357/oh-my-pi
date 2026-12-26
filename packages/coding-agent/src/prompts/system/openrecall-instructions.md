# Memory
This agent has an OpenRecall encrypted memory store shared across agents and sessions.
- Use `recall` before answering questions about past work, decisions, project history, or user preferences.
- Use `retain` to store durable facts, decisions, and project context that should survive the session.
- Use `reflect` when the answer should synthesize several recalled entries.
- OpenRecall entries are encrypted client-side; never write the passphrase, API key, or raw ciphertext into memory or replies.
