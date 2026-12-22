# 006: No automatic calls

| | |
| --- | --- |
| Status | Active, in fork since `1.0.3-fork.3`. Temporary: until the owner decides when Claude may call |
| Upstream base | `v1.0.3` (`4e0aa20`) |
| Upstream PR | Not submitted |
| Tested on a real call | Not applicable |

## What it does

Upstream's plugin has a `Stop` hook. Each time Claude finishes a turn, in every project, a prompt decides whether Claude should phone the user. The fork removes that hook, so ending a turn never triggers a call.

The call tools and the skill still work: "call me" in a prompt starts a call. Claude can also still decide to call by itself, because the skill suggests it for finished work and blocking questions.

The secret guardrails in `.claude/settings.json` and `.githooks/` are other hooks and are unchanged.

## Settings

None.

## Files touched

Upstream files changed:

| File | Change | Risk |
| --- | --- | --- |
| `hooks/hooks.json` | Deleted | Medium: if upstream edits it, git reports a modify/delete conflict. Keep it deleted |

## How it works (for resolving conflicts)

Claude Code loads `hooks/hooks.json` from a plugin automatically, without `plugin.json` mentioning it. So the file must not exist.

To bring upstream's hook back: `git checkout 4e0aa20 -- hooks/hooks.json`. Decide first when a call is wanted, for example not when the owner is at home.

## Tests

None: there is nothing left to run.

## Retest after upstream sync

- [ ] `hooks/hooks.json` does not exist, and `plugin.json` has no `hooks` entry
- [ ] Finishing a task in Claude Code doesn't trigger a call
