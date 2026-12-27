Record the tutor course's state. It is saved as you call this and drawn on the user's screen as a progress map.

Single `op` field:
- `create`: start the course a `/tutor new` interview settled; only while no course is active. Requires `topic` and `subskills`; optional `goal` (what the user wants to be able to do), `target`, `preferences` (the user's standing requests, in their words).
- `outline`: set the course's subskills. Requires `subskills` (each `name`, optional `group` for a branch of a wide topic). Replaces the list; a subskill whose name is kept keeps its level. Subskill names are unique. Optional `target` (1 to 5) sets the level every subskill must reach.
- `level`: set one subskill's level. Requires `subskill` (its name) and `level` (0 to 5). When changing the level, you MUST supply fresh `because` evidence: what the user did to earn it (held an answer under a probe, found their own contradiction, predicted a real run, built a case that breaks something). The user sees this evidence.
- `define`: record a term the user now knows. Requires `term` and `text` (its meaning, one line); optional `subskill` that introduced it. Defining a term again replaces its meaning.
- `note`: append one line to the course notes. Requires `text`.
- `prefer`: record a standing request from the user about format, pace, scope or style. Requires `text`, in their words.
- `get`: return the course as stored (the user may have edited it).

```
tutor({op:"outline", subskills:[{name:"Handshake"},{name:"Slow start", group:"Congestion"}]})
tutor({op:"level", subskill:"Slow start", level:3, because:"predicted cwnd doubling per RTT without help"})
tutor({op:"define", term:"ssthresh", text:"the window size at which slow start hands over to congestion avoidance", subskill:"Slow start"})
tutor({op:"note", text:"Slow start: predicted cwnd doubling per RTT unaided; unsure why it stops at ssthresh."})
tutor({op:"prefer", text:"answers as a/b/c, no code exercises"})
```
