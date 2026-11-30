---
description: Commit changes on a feature branch and open a DRAFT PR
argument-hint: "[branch name]"
---
Create a feature branch (or use ${1:-the current branch if not main/master}), commit all changes with a clear message, and open a DRAFT pull request.

Steps:
1. Check the current branch. If on main or master, create a new feature branch.
2. Stage and commit changes with a descriptive commit message.
3. Push the branch to origin.
4. Open a DRAFT PR targeting main (or the configured default branch).
5. Never push directly to the default branch.
6. Never merge or enable auto-merge.

Report the PR URL when done.
