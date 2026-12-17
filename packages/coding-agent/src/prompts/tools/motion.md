An action that affects other omp sessions on this machine (reboot a server, stop a shared service, rewrite a shared branch) put to all of them before it happens. Every other interactive session's main agent must answer; the motion carries once all said `aye` and fails on the first `nay`.

- `propose`: announce `text`: the action, what it interrupts, and for how long. A background job reports the outcome; `wait` blocks on it. NEVER act before it carries. Cancelling the job withdraws the motion. One open motion per session.
- `vote`: answer the motion `id` you were sent (optional when you owe one answer):
  - `aye`: nothing of yours is in the way.
  - `hold`: work of yours is in flight that the action would break. `reason` says what and how long. Vote `aye` as soon as it is done; the mover waits for you.
  - `nay`: the action must not happen now. `reason` says why and what would change your answer.
- `withdraw`: take your open motion back.
- `list`: open and just-settled motions with every answer.

Rules:
- Answer a motion before your next tool call; other calls are refused until you do. Only `vote` counts, alone in its `bash` call (no `;`, `&&` or pipe after it). Answer for your whole session: check your subagents and background jobs first.
- `hold` and `nay` need `reason`. A reason the mover can act on beats a bare refusal.
- A failed motion is final for that proposal. Read the reasons, fix what they name or wait, then propose again.
- Only a top-level agent proposes and votes, not a subagent, `/tan` clone or advisor.
