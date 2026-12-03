# my-gits

A local page listing every git repo on this PC, including the ones with no remote, and what isn't
safe on a remote yet.

- Run `./run.sh` (or **▶ Start** on its card in [Alex's portal](https://github.com/Dralexgon/my-websites)), then open
  <http://localhost:8470>. Python standard library only, no build step.
- It walks `~` for `.git` folders (skipping hidden folders, `node_modules`, venvs, `target`…, see
  the top of `server.py`) and adds each repo's linked worktrees. Scan other folders with
  `./run.sh --root ~/a --root /b`, change the port with `--port`.
- For each repo: current branch, **unpushed commits** (commits reachable from no remote branch, so
  it also catches branches with no upstream), ahead / behind its upstream, uncommitted changes
  (staged, modified, untracked, conflicts) and the files, stashes, no remote, detached HEAD,
  worktree / submodule, and broken repos.
- The tiles at the top are the filters (**Needs attention** = unpushed, uncommitted, stashed or no
  remote). Click a repo for its branches, changes and remotes.
- **Behind** only knows what the last `git fetch` saw: **Fetch** (per repo) and **Fetch all** run
  `git fetch --all --prune` (never a prompt: SSH runs in batch mode). Nothing else writes to the repos.
- Only listens on `127.0.0.1` and checks the `Host` header: the page shows paths and remote URLs
  (credentials in URLs are hidden), it's not meant to be shared or funneled.

Made by Dralexgon.
