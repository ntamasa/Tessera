# agent-panel

A Claude Code mod: a side panel of the session's subagents. Each agent type has its own costumed Claude doll and color, with a live status, model, effort, context, estimated cost and running time. The top of the panel shows the 5-hour and weekly usage limits and the session's cost; the limits also stay in the status line while the panel is closed.

- `/agent-panel` shows or hides it. It opens by itself once per session, when the first subagent starts (terminals from 144 columns).
- Click an agent's name for its last steps; `Open` goes to its transcript, where you can write to it.
- With the keyboard: `Ctrl+X Tab` enters the panel (bind `abovePrompt:focus` to a key of your own in `~/.claude/keybindings.json`), the arrows or Tab pick an agent, Enter unfolds it, Esc leaves.
- When the agents would not fit, the rows shrink and drop the dolls.

## Dolls and colors

Open [`docs/doll-picker.html`](docs/doll-picker.html) in a browser to pick them by eye, your own agent types included, and download the settings file. It is one file and works offline.

Put overrides in `~/.claude/agent-panel.json` (Windows: `%USERPROFILE%\.claude\agent-panel.json`) and reopen the panel:

```json
{ "implementer": { "doll": "coder", "color": "#5fd068" } }
```

Dolls: `cowboy`, `coder`, `writer`, `wizard`, `detective`, `knight`, `scientist`, `painter`, `builder`, `pirate`. A type not listed gets a fixed doll and color picked from its name.

`autoOpen`, `animate`, `density` and `dollSize` are in `/config`. Costs are estimates, not a bill.
