#!/usr/bin/env python3
"""my-gits: a local page listing every git repo on this PC and what isn't pushed yet.

Run:  python3 server.py [--port 8470] [--root ~ ...]
Then open http://localhost:8470

Only listens on 127.0.0.1: the page shows paths and remote URLs, it's not meant to be shared.
Standard library only.
"""

import argparse
import json
import os
import re
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

HERE = Path(__file__).resolve().parent
HOME = Path.home()

# Folders never walked into while looking for repos (by name, anywhere in the tree).
SKIP_NAMES = {
    "node_modules", "__pycache__", ".venv", "venv", "site-packages", "target",
    ".next", ".gradle", ".cargo", ".rustup", ".npm", ".nix-defexpr", "result",
}
# Hidden folders are skipped too (caches, editor extensions, app data), except these.
HIDDEN_ALLOWED = set()
# Paths (relative to a root) never walked into.
SKIP_PATHS = {".local", ".cache", ".vscode", ".mozilla", ".steam", ".var", "snap"}

GIT_ENV = {
    **os.environ,
    "GIT_TERMINAL_PROMPT": "0",  # never hang on a password prompt
    "GIT_SSH_COMMAND": "ssh -o BatchMode=yes -o ConnectTimeout=10",
    "LC_ALL": "C",
}


def git(repo, *args, timeout=20):
    """Run git in repo, return stdout (raises on failure)."""
    out = subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True, text=True, timeout=timeout, env=GIT_ENV,
    )
    if out.returncode != 0:
        raise RuntimeError(out.stderr.strip() or f"git {args[0]} failed")
    return out.stdout


def find_repos(roots):
    """Every folder holding a .git (dir for a normal repo, file for a worktree / submodule)."""
    found = []
    for root in roots:
        root = Path(root).expanduser()
        for dirpath, dirnames, filenames in os.walk(root, onerror=None):
            if ".git" in dirnames or ".git" in filenames:
                found.append(dirpath)
            rel = os.path.relpath(dirpath, root)
            keep = []
            for d in dirnames:
                if d == ".git" or d in SKIP_NAMES:
                    continue
                if d.startswith(".") and d not in HIDDEN_ALLOWED:
                    continue
                if os.path.normpath(os.path.join(rel, d)) in SKIP_PATHS:
                    continue
                if os.path.islink(os.path.join(dirpath, d)):
                    continue
                keep.append(d)
            dirnames[:] = keep
    return sorted(set(found))


def hide_credentials(url):
    """https://user:token@host/x -> https://host/x (never show a token on the page)."""
    return re.sub(r"^(\w+://)[^/@]+@", r"\1", url)


def web_url(url):
    """A browsable https URL for a GitHub / GitLab remote, else None."""
    url = hide_credentials(url)
    m = re.match(r"^(?:ssh://)?[\w.-]+@([\w.-]+)[:/](.+?)(?:\.git)?/?$", url)
    if m:
        return f"https://{m.group(1)}/{m.group(2)}"
    if url.startswith(("https://", "http://")):
        return re.sub(r"\.git/?$", "", url)
    return None


def inspect(path):
    """Everything the page shows about one repo."""
    repo = {"path": path, "name": os.path.basename(path)}
    try:
        git_dir = Path(git(path, "rev-parse", "--absolute-git-dir").strip())
    except Exception as e:  # noqa: BLE001  (not a repo any more, broken .git, OneDrive placeholder…)
        repo["error"] = str(e).splitlines()[-1] if str(e) else "not a git repository"
        return repo

    common = Path(git(path, "rev-parse", "--path-format=absolute", "--git-common-dir").strip())
    repo["worktree_of"] = str(common.parent) if common != git_dir and common.name == ".git" else None
    try:
        repo["submodule_of"] = git(path, "rev-parse", "--show-superproject-working-tree").strip() or None
    except Exception:  # noqa: BLE001
        repo["submodule_of"] = None

    # Remotes
    remotes = {}
    for line in git(path, "remote", "-v").splitlines():
        name, url, kind = line.split()[:3]
        if kind == "(fetch)":
            remotes[name] = {"name": name, "url": hide_credentials(url), "web": web_url(url)}
    repo["remotes"] = list(remotes.values())

    # Working tree: branch, upstream, changes (one porcelain v2 call)
    st = git(path, "status", "--porcelain=v2", "--branch", "--untracked-files=normal")
    head, staged, unstaged, untracked, conflicts = None, 0, 0, 0, 0
    changed = []
    for line in st.splitlines():
        if line.startswith("# branch.head "):
            head = line.split(" ", 2)[2]
        elif line.startswith(("1 ", "2 ")):
            xy = line.split(" ")[1]
            if xy[0] != ".":
                staged += 1
            if xy[1] != ".":
                unstaged += 1
            changed.append((xy.replace(".", " "), line.split(" ", 8 if line[0] == "1" else 9)[-1].split("\t")[0]))
        elif line.startswith("u "):
            conflicts += 1
            changed.append(("UU", line.split(" ", 10)[-1]))
        elif line.startswith("? "):
            untracked += 1
            changed.append(("??", line[2:]))
    repo["head"] = None if head == "(detached)" else head
    repo["detached"] = head == "(detached)"
    repo["changes"] = {"staged": staged, "unstaged": unstaged, "untracked": untracked, "conflicts": conflicts}
    repo["changed_files"] = [{"xy": xy, "file": f} for xy, f in changed[:50]]

    # Branches: upstream ahead / behind, and commits that are on no remote at all
    branches = []
    fmt = "%(refname:short)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(committerdate:unix)%00%(contents:subject)"
    for line in git(path, "for-each-ref", f"--format={fmt}", "refs/heads").splitlines():
        name, upstream, track, date, subject = line.split("\0")
        ahead = int(m.group(1)) if (m := re.search(r"ahead (\d+)", track)) else 0
        behind = int(m.group(1)) if (m := re.search(r"behind (\d+)", track)) else 0
        try:
            # Not reachable from any remote-tracking branch = would be lost with this folder
            local_only = int(git(path, "rev-list", "--count", name, "--not", "--remotes").strip())
        except Exception:  # noqa: BLE001
            local_only = None
        branches.append({
            "name": name,
            "upstream": upstream or None,
            "gone": track == "gone",
            "ahead": ahead,
            "behind": behind,
            "local_only": local_only,
            "date": int(date or 0),
            "subject": subject,
            "current": name == head,
        })
    branches.sort(key=lambda b: (not b["current"], -b["date"]))
    repo["branches"] = branches

    try:
        repo["stashes"] = len(git(path, "stash", "list").splitlines())
    except Exception:  # noqa: BLE001
        repo["stashes"] = 0

    try:
        ct, subject = git(path, "log", "-1", "--format=%ct%x00%s").strip().split("\0", 1)
        repo["last_commit"] = {"date": int(ct), "subject": subject}
    except Exception:  # noqa: BLE001  (no commit yet)
        repo["last_commit"] = None

    fetch_head = common / "FETCH_HEAD"
    repo["fetched"] = int(fetch_head.stat().st_mtime) if fetch_head.exists() else None

    # Summary for the filters
    has_remote = bool(remotes)
    repo["unpushed"] = sum(b["local_only"] or 0 for b in branches) if has_remote else 0
    repo["behind"] = sum(b["behind"] for b in branches)
    repo["dirty"] = staged + unstaged + untracked + conflicts
    repo["no_upstream"] = [b["name"] for b in branches if has_remote and not b["upstream"] and (b["local_only"] or 0) > 0]
    repo["state"] = (
        "no-remote" if not has_remote
        else "unpushed" if repo["unpushed"]
        else "dirty" if repo["dirty"] or repo["stashes"]
        else "behind" if repo["behind"]
        else "clean"
    )
    return repo


class Scanner:
    """Keeps the last scan; one scan at a time."""

    def __init__(self, roots):
        self.roots = roots
        self.lock = threading.Lock()
        self.result = None

    def scan(self):
        with self.lock:
            t0 = time.time()
            paths = find_repos(self.roots)
            paths = sorted(set(paths) | self._worktrees(paths))
            with ThreadPoolExecutor(max_workers=8) as pool:
                repos = list(pool.map(self._safe_inspect, paths))
            self.result = {
                "repos": repos,
                "scanned_at": int(time.time()),
                "took": round(time.time() - t0, 2),
                "roots": [str(Path(r).expanduser()) for r in self.roots],
                "home": str(HOME),
            }
            return self.result

    @staticmethod
    def _worktrees(paths):
        """Linked worktrees can sit in skipped (hidden) folders: ask each repo for its own."""
        extra = set()
        for p in paths:
            try:
                out = git(p, "worktree", "list", "--porcelain")
            except Exception:  # noqa: BLE001
                continue
            extra |= {l[9:] for l in out.splitlines() if l.startswith("worktree ") and os.path.isdir(l[9:])}
        return extra

    @staticmethod
    def _safe_inspect(path):
        try:
            return inspect(path)
        except Exception as e:  # noqa: BLE001
            return {"path": path, "name": os.path.basename(path), "error": str(e)}

    def refresh_one(self, path):
        repo = self._safe_inspect(path)
        if self.result:
            self.result["repos"] = [repo if r["path"] == path else r for r in self.result["repos"]]
        return repo

    def known(self, path):
        return bool(self.result) and any(r["path"] == path for r in self.result["repos"])


class Handler(SimpleHTTPRequestHandler):
    scanner: Scanner
    port: int

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(HERE / "public"), **kw)

    def log_message(self, fmt, *args):
        pass

    def _host_ok(self):
        # Blocks DNS rebinding: only answer to our own loopback names
        host = (self.headers.get("Host") or "").lower()
        return host in {f"127.0.0.1:{self.port}", f"localhost:{self.port}"}

    def _json(self, data, code=200):
        body = json.dumps(data).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        if not self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def do_GET(self):
        if not self._host_ok():
            return self._json({"error": "bad host"}, 403)
        url = urlparse(self.path)
        if url.path == "/api/repos":
            refresh = parse_qs(url.query).get("refresh") == ["1"]
            data = self.scanner.result if (self.scanner.result and not refresh) else self.scanner.scan()
            return self._json(data)
        return super().do_GET()

    def do_POST(self):
        if not self._host_ok():
            return self._json({"error": "bad host"}, 403)
        origin = self.headers.get("Origin")
        # Through the websites hub (nginx at <hub>/my-gits/): the page's address is in X-Forwarded-Host
        if origin and urlparse(origin).netloc not in {self.headers.get("Host"), self.headers.get("X-Forwarded-Host")}:
            return self._json({"error": "bad origin"}, 403)
        if self.headers.get("Content-Type") != "application/json":
            return self._json({"error": "json only"}, 415)
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        except ValueError:
            return self._json({"error": "bad json"}, 400)

        if self.path == "/api/fetch":
            path = body.get("path")
            if not self.scanner.known(path):
                return self._json({"error": "unknown repo"}, 404)
            try:
                git(path, "fetch", "--all", "--prune", "--quiet", timeout=90)
                err = None
            except Exception as e:  # noqa: BLE001
                err = str(e).splitlines()[-1] if str(e) else "fetch failed"
            repo = self.scanner.refresh_one(path)
            if err:
                repo = {**repo, "fetch_error": err}
            return self._json(repo)
        return self._json({"error": "not found"}, 404)


def main():
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--port", type=int, default=8470)
    p.add_argument("--root", action="append", help="folder to scan (repeatable, default: ~)")
    args = p.parse_args()

    scanner = Scanner(args.root or [str(HOME)])
    Handler.scanner = scanner
    Handler.port = args.port
    threading.Thread(target=scanner.scan, daemon=True).start()  # warm the cache
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"my-gits on http://localhost:{args.port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
