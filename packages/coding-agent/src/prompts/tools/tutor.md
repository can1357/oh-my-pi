Record the tutor course's state. It is saved as you call this and drawn on the user's screen as a progress map.

Single `op` field:
- `outline`: set the course's subskills. Requires `subskills` (each `name`, optional `group` for a branch of a wide topic). Replaces the list; a subskill whose name is kept keeps its level. Optional `target` (1 to 5) sets the level every subskill must reach.
- `level`: set one subskill's level. Requires `subskill` (its name) and `level` (0 to 5).
- `note`: append one line to the course notes. Requires `text`.
- `prefer`: record a standing request from the user about format, pace, scope or style. Requires `text`, in their words.
- `get`: return the course as stored (the user may have edited it).

```
tutor({op:"outline", subskills:[{name:"Handshake"},{name:"Slow start", group:"Congestion"}]})
tutor({op:"level", subskill:"Slow start", level:3})
tutor({op:"note", text:"Slow start: predicted cwnd doubling per RTT unaided; unsure why it stops at ssthresh."})
tutor({op:"prefer", text:"answers as a/b/c, no code exercises"})
```
