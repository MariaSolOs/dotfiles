---
name: rebase-develop
description: Rebases the current Git branch onto the latest `origin/develop` and resolves any merge conflicts. Use when the user asks to rebase on/with develop, update the branch with develop, or fix conflicts from a rebase onto develop.
---

# Rebase onto `develop`

Running this skill counts as explicit permission to run the mutating `git` commands below (`fetch`, `rebase`, `add`, `rebase --continue`, and the push in step 5). Don't run any other mutating `git` command unless the user asks.

## 1. Preflight

1. Run `git status`.
    - If a rebase is already in progress (`rebase in progress` / `.git/rebase-merge` or `.git/rebase-apply` exists), skip to step 3 and resolve the current conflicts.
    - If the working tree has uncommitted changes, stop and ask the user what to do (commit, stash, or abort). Don't stash on your own.
2. Note the current branch and its tip (`git rev-parse HEAD`) so you can report it and the user can recover with `git reset --hard <sha>` if needed.

## 2. Fetch and rebase

```sh
git fetch origin develop && git rebase origin/develop
```

If the rebase finishes cleanly, go to step 4.

## 3. Resolve conflicts

Repeat for each stopped commit:

1. Find out what is being applied and why it conflicts:
    - `git status` and `git diff --name-only --diff-filter=U` for conflicted files.
    - `git log -1 --format='%h %s' REBASE_HEAD` and `git show REBASE_HEAD` for the branch commit being replayed (the change the user made).
    - `git log --oneline ORIG_HEAD..origin/develop -- <file>` (or `git log --oneline $(git merge-base ORIG_HEAD origin/develop)..origin/develop -- <file>`) to see what `develop` changed in that file.
    - Remember that during a rebase, `HEAD`/"ours" is `develop` plus already-replayed commits, and "theirs" is the branch commit being replayed.
2. Resolve each file by preserving the intent of **both** sides: keep `develop`'s changes and re-apply the branch commit's change on top of them. Don't blindly pick `--ours` or `--theirs`. Common cases:
    - Renamed/moved code on `develop`: apply the branch change at the new location.
    - Changed APIs/signatures on `develop`: adapt the branch change to the new API.
    - Lockfiles and generated files: take `develop`'s version (`git checkout --ours <file>`) and regenerate with the project's tooling if the branch commit changed dependencies or sources that feed them.
    - Deleted-vs-modified: check whether `develop` moved the code elsewhere; if so, port the change there, otherwise ask the user.
3. Make sure no conflict markers remain: `git diff --check` and `rg -n '^(<<<<<<<|=======|>>>>>>>)( |$)' <files>`.
4. Stage the resolved files with `git add <files>` and continue without opening an editor:

    ```sh
    GIT_EDITOR=true git rebase --continue
    ```

    Keep the original commit messages. If a commit becomes empty, ask the user before running `git rebase --skip`.

If the intent of a conflict is genuinely ambiguous (for example both sides rewrote the same logic differently), stop and ask the user with the options you see rather than guessing. Never run `git rebase --abort` without asking.

## 4. Validate

After the rebase completes, run the project's fast checks relevant to the touched files (type-check, lint, compile, targeted tests), following project conventions in `AGENTS.md` or similar. Conflict resolutions that compile on their own can still break against other `develop` changes. Fix problems in the appropriate commit when practical; otherwise report them and ask how the user wants to proceed (amend vs. a follow-up commit).

## 5. Force-push

Push only once the rebase is complete and validation passes (or the user has said to push anyway). Never push `develop` itself or any other shared base branch.

- If the branch has an upstream on `origin` (`git rev-parse --abbrev-ref @{u}`), force-push with a lease so you don't overwrite commits someone else pushed:

    ```sh
    git push --force-with-lease
    ```

- If the branch has never been pushed, push it and set its upstream: `git push -u origin <branch>`.

If the push is rejected because the lease is stale (the remote branch has commits you don't have), don't retry with `--force`. Stop and ask the user how to proceed.

## 6. Report

Summarize briefly:

- The old and new branch tips, and how many commits were replayed.
- Each conflicted file and how it was resolved (one line each), calling out any non-obvious decisions.
- Validation results.
- The push result, or why the branch wasn't pushed.
