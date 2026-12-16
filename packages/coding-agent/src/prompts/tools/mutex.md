Named locks on resources shared with other omp sessions on this machine and with other agents of this session: a server, a GPU, a deploy, a checkout.

- `acquire`: take the mutex `name`, saying in `reason` what you will do with it. Free: it is yours at once. Held: you join the line and a background job reports the grant; `wait` blocks on it. Cancelling that job leaves the line.
  - Some mutexes also need a motion (`motion: true`, or set by their guard): once you are first, your `reason` goes to every other session, and the mutex is yours only when all said `aye`. Write the reason for them: what goes down, for how long.
- `release`: give `name` back, or leave its line. Release as soon as the resource is free again, also when the work failed.
- `list`: every held mutex, its holder, how long, why, and who waits.

Rules:
- A mutex is yours, not your session's: a subagent you spawn passes the guards of what you hold, a sibling agent does not.
- A call refused for a missing mutex names it. Acquire it, then repeat the call; NEVER work around the refusal.
- NEVER keep a mutex across work that does not need it. You are told when someone starts waiting for one you hold.
- A mutex of a subagent is released when it ends; one of an exited session a minute later.
