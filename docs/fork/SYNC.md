# Syncing the fork with upstream

Bring new upstream (ZeframLou/call-me) commits into this fork without losing our changes.
Expect this to take 10 minutes when nothing conflicts, longer when upstream touched the same files as one of our changes.

**Why merge, not rebase:** this fork is public and installed from `main`. Merging upstream into a branch and then fast-forwarding `main` never rewrites published history. Rebasing would require force-pushing `main`.

## When

- The weekly **Upstream watch** GitHub Action reports new commits. With Issues enabled on the repo it opens an "Upstream update available" issue; with Issues off it fails the run and GitHub emails you, with the list in the run summary.
- Or any time: `bash scripts/sync-upstream.sh --check`.

## Steps

The quickest route: run `/sync-upstream` in Claude Code inside this repo, which follows these steps.

1. **Check what's new**

   ```bash
   bash scripts/sync-upstream.sh --check
   ```

   This shows the new upstream commits, upstream's version, and **files changed by both upstream and the fork**. For each of those, open the fork change pages in `docs/fork/changes/` that list the file. Their "How it works" section says what must survive the merge.

2. **Merge on a branch**

   ```bash
   bash scripts/sync-upstream.sh --merge
   ```

   This creates `sync/upstream-<date>` from `main`, merges `upstream/main` with `--no-ff`, and stops if there are conflicts. To resolve them:

   - Keep upstream's new behaviour **and** our change's invariants (each change page's "How it works" section).
   - Plugin manifest versions: take upstream's new version and add `-fork.1`, for example `1.0.4-fork.1`. Keep our env vars and the marketplace name `callme-fork`.
   - `README.md`: take upstream's version and put our banner back on top.
   - If upstream now does what one of our changes does, prefer upstream's code: drop ours and mark the change "Upstreamed".
   - Then run `git add <files>` and `git commit` (the hooks scan the result).

3. **Run every automated check**

   ```bash
   bash scripts/sync-upstream.sh --verify
   ```

   This runs the secret scan, the guardrail tests, the server tests and the typecheck. All must pass.

4. **Work through each change's "Retest after upstream sync" checklist**, including the manual real-call checks for 001 barge-in.

5. **Update the docs**:
   - `docs/fork/README.md`: "Last synced upstream version", "Fork version", and a History row
   - each change page whose files moved or whose invariants changed

6. **Publish**

   ```bash
   git checkout main && git merge --ff-only sync/upstream-<date> && git push origin main
   ```

   The pre-push hook scans the new commits, skipping upstream's own, which are already public. CI runs on the push. Then close the "Upstream update available" issue.

7. **Update your installed plugin**: run `/plugin marketplace update callme-fork` in Claude Code.

## If it goes wrong

- Abort a conflicted merge: `git merge --abort`. `main` is untouched until step 6.
- Throw the attempt away: `git checkout main && git branch -D sync/upstream-<date>`.
- Upstream rewrote a file we patch heavily (for example `phone-call.ts`): take upstream's file, then re-apply our change by hand using its change page. The tests in `server/test/` say when it is back.
