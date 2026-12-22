---
description: Sync this fork with upstream ZeframLou/call-me, keeping our documented changes
---

Sync this fork with upstream by following docs/fork/SYNC.md step by step.

1. Run `bash scripts/sync-upstream.sh --check` and summarise what's new upstream and which files both sides changed. For each shared file, read the fork change pages that list it (docs/fork/changes/NNN-*.md), especially "How it works".
2. Run `bash scripts/sync-upstream.sh --merge`. On conflicts, resolve each file so it keeps upstream's new behaviour AND the invariants from our change pages. For plugin manifest versions use `<upstream version>-fork.1`; for README.md take upstream's and keep our banner on top. If upstream now covers one of our changes, prefer upstream and mark that change "Upstreamed" in docs/fork/README.md.
3. Run `bash scripts/sync-upstream.sh --verify`. Fix failures; never weaken a test or a guardrail to make it pass.
4. Update docs/fork/README.md (last synced upstream version, fork version, history row) and any change page whose files or invariants moved.
5. Commit on the sync branch. Do NOT merge to main or push yet. Report:
   - what upstream changed
   - how each conflict was resolved
   - check results
   - the manual "Retest after upstream sync" items I still need to do (real call)

   Then ask whether to fast-forward main and push.

Never bypass the git hooks or commit secrets: see CLAUDE.md, Rule 1.
