// my-gits: draws the repos from /api/repos (server.py).

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

let data = null;          // last /api/repos answer
let filter = "attention"; // key of FILTERS
const open = new Set();   // paths of the expanded repos (kept across redraws)

// Each filter is also a stat tile. A repo can match several.
const FILTERS = {
  all:       { label: "All repos",        tone: "slate",   test: () => true },
  attention: { label: "Needs attention",  tone: "rose",    test: (r) => needsAttention(r) },
  unpushed:  { label: "Unpushed commits", tone: "rose",    test: (r) => r.unpushed > 0 },
  dirty:     { label: "Uncommitted",      tone: "amber",   test: (r) => r.dirty > 0 || r.stashes > 0 },
  noremote:  { label: "No remote",        tone: "violet",  test: (r) => !r.error && !r.remotes.length },
  behind:    { label: "Behind remote",    tone: "sky",     test: (r) => r.behind > 0 },
  clean:     { label: "All pushed",       tone: "emerald", test: (r) => r.state === "clean" },
  broken:    { label: "Broken",           tone: "slate",   test: (r) => !!r.error },
};

const needsAttention = (r) => !r.error && (r.unpushed > 0 || r.dirty > 0 || r.stashes > 0 || !r.remotes.length);

// Worst first: unpushed, no remote, dirty, behind, clean, broken
const RANK = { unpushed: 0, "no-remote": 1, dirty: 2, behind: 3, clean: 4 };
const TONE = { unpushed: "rose", "no-remote": "violet", dirty: "amber", behind: "sky", clean: "emerald" };
const rank = (r) => (r.error ? 5 : RANK[r.state]);
const tone = (r) => (r.error ? "slate" : TONE[r.state]);

const tilde = (p) => (data && p.startsWith(data.home) ? "~" + p.slice(data.home.length) : p);
const parent = (p) => tilde(p).replace(/\/[^/]+$/, "") || "/";
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function ago(unix) {
  if (!unix) return "never";
  const s = Date.now() / 1000 - unix;
  const steps = [[60, "second"], [60, "minute"], [24, "hour"], [7, "day"], [4.35, "week"], [12, "month"], [Infinity, "year"]];
  let v = s, unit = "second";
  for (const [size, name] of steps) { unit = name; if (v < size) break; v /= size; }
  v = Math.max(1, Math.floor(v));
  return s < 45 ? "just now" : `${plural(v, unit)} ago`;
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 2400);
}

// ---------- Loading ----------

async function load(refresh = false) {
  $("#status").hidden = false;
  $("#status").textContent = refresh ? "Rescanning…" : "Scanning…";
  $("#rescan").disabled = true;
  try {
    const res = await fetch(`api/repos${refresh ? "?refresh=1" : ""}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
    render();
  } catch (e) {
    $("#status").textContent = `Couldn't scan: ${e.message}. Is server.py running?`;
  } finally {
    $("#rescan").disabled = false;
  }
}

async function fetchRepo(path) {
  const res = await fetch("api/fetch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
  const repo = await res.json();
  if (!res.ok) throw new Error(repo.error || `HTTP ${res.status}`);
  data.repos = data.repos.map((r) => (r.path === path ? repo : r));
  return repo;
}

async function fetchAll() {
  const btn = $("#fetch-all");
  const todo = data.repos.filter((r) => !r.error && r.remotes.length);
  btn.disabled = true;
  let done = 0;
  const failed = [];
  const worker = async () => {
    while (todo.length) {
      const r = todo.shift();
      try {
        const repo = await fetchRepo(r.path);
        if (repo.fetch_error) failed.push(r.name);
      } catch { failed.push(r.name); }
      btn.textContent = `Fetching ${++done}…`;
    }
  };
  await Promise.all([1, 2, 3, 4].map(worker));
  btn.disabled = false;
  btn.textContent = "Fetch all";
  render();
  toast(failed.length ? `Fetched, ${failed.length} failed: ${failed.join(", ")}` : `Fetched ${plural(done, "repo")}`);
}

// ---------- Drawing ----------

function render() {
  const hideSub = $("#hide-sub").checked;
  const repos = data.repos.filter((r) => !(hideSub && r.submodule_of));

  // Stat tiles
  $("#stats").innerHTML = Object.entries(FILTERS).map(([key, f]) => {
    const n = repos.filter(f.test).length;
    if (key === "broken" && !n) return "";
    return `<button type="button" class="stat" data-filter="${key}" data-tone="${f.tone}"
              aria-pressed="${filter === key}" ${n ? "" : "data-empty"}>
        <span class="stat__count">${n}</span>
        <span class="stat__label"><span class="dot"></span>${f.label}</span>
      </button>`;
  }).join("");

  // Filter, search, sort
  const q = $("#search").value.trim().toLowerCase();
  let shown = repos.filter(FILTERS[filter].test).filter((r) => !q || [
    r.name, tilde(r.path), r.head, ...(r.branches || []).map((b) => b.name), ...(r.remotes || []).map((x) => x.url),
  ].some((s) => s && s.toLowerCase().includes(q)));

  const sort = $("#sort").value;
  const byName = (a, b) => a.name.localeCompare(b.name);
  const recent = (r) => r.last_commit?.date || 0;
  shown.sort({
    attention: (a, b) => rank(a) - rank(b) || recent(b) - recent(a),
    recent: (a, b) => recent(b) - recent(a),
    name: byName,
    path: (a, b) => tilde(a.path).localeCompare(tilde(b.path)),
  }[sort]);

  // Group by folder when sorted by folder, else one list
  const groups = new Map();
  for (const r of shown) {
    const key = sort === "path" ? parent(r.path) : "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  $("#groups").innerHTML = shown.length
    ? [...groups].map(([title, list]) => `
        <section class="group">
          ${title ? `<h2 class="group__title">${esc(title)} <small>${list.length}</small></h2>` : ""}
          <div class="list">${list.map(repoHtml).join("")}</div>
        </section>`).join("")
    : `<div class="empty">${filter === "attention" && !q ? "Nothing to push or commit, everything is safe on a remote ✨" : "No repo matches."}</div>`;

  $("#status").hidden = true;
  $("#subtitle").textContent = `${plural(repos.length, "repo")} on this PC, ${repos.filter(needsAttention).length} need attention.`;
  $("#scan-info").textContent = `Scanned ${data.roots.map(tilde).join(", ")} ${ago(data.scanned_at)} in ${data.took}s`;
}

function badges(r) {
  const b = [];
  const add = (t, text, title = "") => b.push(`<span class="badge" data-tone="${t}" title="${esc(title)}">${text}</span>`);
  if (r.error) { add("slate", "broken", r.error); return b.join(""); }
  if (!r.remotes.length) add("violet", "no remote", "Only on this PC");
  if (r.unpushed) add("rose", `↑ ${r.unpushed} unpushed`, "Commits on no remote");
  if (r.no_upstream.length) add("rose", `${plural(r.no_upstream.length, "new branch")}`, `Not on any remote: ${r.no_upstream.join(", ")}`);
  if (r.dirty) add("amber", plural(r.dirty, "change"), describeChanges(r.changes));
  if (r.stashes) add("amber", plural(r.stashes, "stash"), "git stash list");
  if (r.behind) add("sky", `↓ ${r.behind} behind`, "On the remote, not here (as of the last fetch)");
  if (r.detached) add("slate", "detached HEAD");
  if (r.worktree_of) add("slate", "worktree", `Worktree of ${tilde(r.worktree_of)}`);
  if (r.submodule_of) add("slate", "submodule", `Submodule of ${tilde(r.submodule_of)}`);
  if (!b.length) add("emerald", "✓ pushed");
  return b.join("");
}

function describeChanges(c) {
  return [
    c.staged && `${c.staged} staged`,
    c.unstaged && `${c.unstaged} modified`,
    c.untracked && `${c.untracked} untracked`,
    c.conflicts && `${c.conflicts} conflicts`,
  ].filter(Boolean).join(", ");
}

function repoHtml(r) {
  const head = r.error ? "" : r.detached ? "detached" : r.head;
  const last = r.last_commit;
  return `
    <details class="repo" data-path="${esc(r.path)}" ${open.has(r.path) ? "open" : ""}>
      <summary class="repo__head">
        <span class="dot" data-tone="${tone(r)}"></span>
        <span class="repo__title">
          <span class="repo__name">${esc(r.name)}${head ? `<small>${esc(head)}</small>` : ""}</span>
          <span class="repo__meta">
            <code>${esc(tilde(r.path))}</code>
            ${last ? `<span>${ago(last.date)}</span><span class="subject">${esc(last.subject)}</span>` : r.error ? "" : "<span>no commits yet</span>"}
          </span>
        </span>
        <span class="badges">${badges(r)}</span>
      </summary>
      ${open.has(r.path) ? bodyHtml(r) : ""}
    </details>`;
}

function bodyHtml(r) {
  if (r.error) {
    return `<div class="repo__body"><p class="error">${esc(r.error)}</p>
      <div class="actions"><button class="btn btn-small" data-act="copy" type="button">Copy path</button></div></div>`;
  }
  const hasRemote = r.remotes.length > 0;
  const branches = r.branches.map((b) => {
    const sync = !hasRemote ? `<span class="muted">—</span>`
      : !b.upstream ? (b.local_only ? `<span class="warn">no upstream</span>` : `<span class="muted">no upstream</span>`)
      : b.gone ? `<span class="warn">upstream gone</span>`
      : [b.ahead && `<span class="warn">↑${b.ahead}</span>`, b.behind && `<span>↓${b.behind}</span>`].filter(Boolean).join(" ") || `<span class="okay">in sync</span>`;
    const lonely = !hasRemote ? `<span class="muted">—</span>`
      : b.local_only ? `<span class="warn">${b.local_only}</span>` : `<span class="okay">0</span>`;
    return `<tr>
      <td><code>${esc(b.name)}</code>${b.current ? ` <span class="muted">(current)</span>` : ""}</td>
      <td><code class="muted">${esc(b.upstream || "")}</code></td>
      <td class="num">${sync}</td>
      <td class="num">${lonely}</td>
      <td class="num muted">${ago(b.date)}</td>
      <td class="subject" title="${esc(b.subject)}">${esc(b.subject)}</td>
    </tr>`;
  }).join("");

  const remotes = hasRemote
    ? `<ul class="remotes">${r.remotes.map((x) => `<li><strong>${esc(x.name)}</strong>
        ${x.web ? `<a href="${esc(x.web)}" target="_blank" rel="noopener"><code>${esc(x.url)}</code></a>` : `<code>${esc(x.url)}</code>`}</li>`).join("")}</ul>
       <p class="muted" style="margin:4px 0 0;font-size:.8rem">Last fetch: ${ago(r.fetched)}${r.fetch_error ? ` · <span class="error">${esc(r.fetch_error)}</span>` : ""}</p>`
    : `<p class="muted" style="margin:0;font-size:.85rem">No remote: this repo only exists on this PC.</p>`;

  const files = r.changed_files.length
    ? `<div class="section"><h3>Changes · ${esc(describeChanges(r.changes))}</h3>
        <ul class="files">${r.changed_files.map((f) => `<li><span class="xy">${esc(f.xy)}</span><code>${esc(f.file)}</code></li>`).join("")}
        ${r.dirty > r.changed_files.length ? `<li class="muted">… and ${r.dirty - r.changed_files.length} more</li>` : ""}</ul></div>`
    : "";

  return `<div class="repo__body">
    ${r.branches.length ? `<div class="section"><h3>Branches</h3><table>
      <thead><tr><th>Branch</th><th>Upstream</th><th>vs upstream</th><th title="Commits reachable from no remote branch">Only here</th><th>Last commit</th><th></th></tr></thead>
      <tbody>${branches}</tbody></table></div>` : ""}
    ${files}
    ${r.stashes ? `<div class="section"><h3>Stashes</h3><p style="margin:0;font-size:.85rem">${plural(r.stashes, "stash")}: <code>git stash list</code></p></div>` : ""}
    <div class="section"><h3>Remotes</h3>${remotes}</div>
    <div class="actions">
      ${hasRemote ? `<button class="btn btn-small" data-act="fetch" type="button">Fetch</button>` : ""}
      <button class="btn btn-small" data-act="copy" type="button">Copy path</button>
      <button class="btn btn-small" data-act="refresh" type="button">Refresh</button>
    </div>
  </div>`;
}

// ---------- Events ----------

$("#stats").addEventListener("click", (e) => {
  const tile = e.target.closest("[data-filter]");
  if (!tile) return;
  filter = tile.dataset.filter === filter ? "all" : tile.dataset.filter;
  render();
});
$("#search").addEventListener("input", render);
$("#sort").addEventListener("change", () => { localStorage.setItem("my-gits-sort", $("#sort").value); render(); });
$("#hide-sub").addEventListener("change", render);
$("#rescan").addEventListener("click", () => load(true));
$("#fetch-all").addEventListener("click", fetchAll);

// Open / close: draw the details lazily
$("#groups").addEventListener("toggle", (e) => {
  const el = e.target;
  if (!el.matches?.(".repo")) return;
  const path = el.dataset.path;
  if (el.open) {
    open.add(path);
    if (!el.querySelector(".repo__body")) {
      el.insertAdjacentHTML("beforeend", bodyHtml(data.repos.find((r) => r.path === path)));
    }
  } else open.delete(path);
}, true);

$("#groups").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  const path = btn.closest(".repo").dataset.path;
  const act = btn.dataset.act;
  if (act === "copy") {
    await navigator.clipboard.writeText(path).catch(() => {});
    return toast("Path copied");
  }
  btn.disabled = true;
  btn.textContent = act === "fetch" ? "Fetching…" : "Refreshing…";
  try {
    if (act === "fetch") {
      const repo = await fetchRepo(path);
      toast(repo.fetch_error ? `Fetch failed: ${repo.fetch_error}` : `Fetched ${repo.name}`);
    } else {
      // A fetch-less refresh: rescan just re-reads everything (fast enough)
      const res = await fetch("api/repos?refresh=1");
      data = await res.json();
    }
  } catch (err) {
    toast(err.message);
  }
  render();
});

// ---------- Theme ----------

const root = document.documentElement;
const themeBtn = $("#theme-toggle");
const paintTheme = () => (themeBtn.textContent = root.dataset.theme === "dark" ? "☀ Light" : "☾ Dark");
themeBtn.addEventListener("click", () => {
  root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
  try { localStorage.setItem("theme", root.dataset.theme); } catch {}
  paintTheme();
});
paintTheme();

try { $("#sort").value = localStorage.getItem("my-gits-sort") || "attention"; } catch {}
load();
