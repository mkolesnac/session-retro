---
name: quiet
description: "Use when the owner asks that the session watcher leave no note about this session (session-retro): when it ends, this session is not profiled and gets no 'worth a retro' note. Only this session; the plugin option watch, in /config, turns the watcher off everywhere. Takes no arguments."
---

# /session-retro:quiet

Run:

```
session-retro watch quiet
```

It marks the session it runs in, so the session watcher skips it when it ends: no profile,
no note at the next session start. Say in one line what it printed. If it says the plugin
option `watch` is off, add that the watcher is already off in every project, and that the
option is a row in Claude Code's `/config`.

Nothing else changes: the owner can still run `/session-retro:retro` in this session, and
the notes about earlier sessions are still shown when a session starts.
