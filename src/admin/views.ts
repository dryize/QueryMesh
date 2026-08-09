import type { AdminUser } from "./store.js";
import type { UserKey, HistoryRow } from "./keys.js";
import type { ConnectionRow, ScopeProject } from "./connections.js";

/** HTML-escape untrusted text for safe interpolation into markup. */
export function esc(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const STYLE = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { font: 15px/1.5 system-ui, sans-serif; margin: 0; background: Canvas; color: CanvasText; }
a { color: #2563eb; text-decoration: none; } a:hover { text-decoration: underline; }
header { display: flex; align-items: center; gap: 1.25rem; padding: .75rem 1.25rem;
  border-bottom: 1px solid #8884; background: #8881; }
header .brand { font-weight: 700; letter-spacing: .02em; }
header nav { display: flex; gap: 1rem; } header .spacer { flex: 1; }
main { max-width: 960px; margin: 1.5rem auto; padding: 0 1.25rem; }
h1 { font-size: 1.4rem; margin: 0 0 1rem; } h2 { font-size: 1.1rem; margin: 1.5rem 0 .5rem; }
table { border-collapse: collapse; width: 100%; margin: .5rem 0; }
th, td { text-align: left; padding: .5rem .6rem; border-bottom: 1px solid #8883; vertical-align: top; }
th { font-size: .8rem; text-transform: uppercase; letter-spacing: .04em; opacity: .7; }
td.mono, code { font-family: ui-monospace, monospace; font-size: .85em; }
form.inline { display: inline; }
label { display: block; margin: .6rem 0 .2rem; font-weight: 600; font-size: .9rem; }
input, select, textarea { font: inherit; padding: .45rem .55rem; width: 100%; max-width: 460px;
  border: 1px solid #8886; border-radius: 6px; background: Canvas; color: CanvasText; }
input[type=checkbox] { width: auto; }
button, .btn { font: inherit; padding: .45rem .85rem; border: 1px solid #8886; border-radius: 6px;
  background: #2563eb; color: #fff; cursor: pointer; }
button.secondary, .btn.secondary { background: #8882; color: CanvasText; }
button.danger { background: #dc2626; }
.card { border: 1px solid #8884; border-radius: 10px; padding: 1rem 1.25rem; margin: 1rem 0; }
.flash { padding: .6rem .9rem; border-radius: 8px; margin: 0 0 1rem; }
.flash.ok { background: #16a34a22; border: 1px solid #16a34a55; }
.flash.err { background: #dc262622; border: 1px solid #dc262655; }
.pill { display: inline-block; padding: .1rem .5rem; border-radius: 999px; font-size: .78rem; border: 1px solid #8886; }
.pill.super { background: #7c3aed22; border-color: #7c3aed88; }
.pill.off { background: #dc262622; border-color: #dc262688; }
.muted { opacity: .65; } .right { text-align: right; }
.keybox { font-family: ui-monospace, monospace; background: #8882; padding: .8rem; border-radius: 8px;
  word-break: break-all; margin: .5rem 0; }
.center-wrap { min-height: 80vh; display: grid; place-items: center; }
.center-wrap .card { width: 340px; }
.scope-tree { border: 1px solid #8884; border-radius: 8px; padding: .5rem .25rem; max-width: 560px; }
.scope-row { display: block; padding: .2rem .4rem; border-radius: 6px; }
.scope-row:hover { background: #8881; }
.scope-row input { width: auto; margin-right: .5rem; }
.scope-row.lvl1 { margin-left: 1.4rem; } .scope-row.lvl2 { margin-left: 2.8rem; }
.scope-row.lvl0 { font-weight: 600; }
.scope-row code { opacity: .6; margin-left: .35rem; }
.scope-row input:disabled ~ code, .scope-row input:disabled { opacity: .4; }
.scope-row.covered { opacity: .5; }
`;

function nav(user: AdminUser): string {
  const links =
    user.role === "superadmin"
      ? [
          ["/admin/users", "Users"],
          ["/admin/connections", "Connections"],
          ["/admin/history", "My history"],
          ["/admin/account", "Account"],
        ]
      : [
          ["/admin/history", "My history"],
          ["/admin/account", "Account"],
        ];
  return links.map(([href, label]) => `<a href="${href}">${label}</a>`).join("");
}

export interface LayoutOpts {
  title: string;
  user?: AdminUser;
  csrf?: string;
  flash?: { ok?: string; err?: string };
}

export function layout(opts: LayoutOpts, body: string): string {
  const header = opts.user
    ? `<header>
         <span class="brand">QueryMesh</span>
         <nav>${nav(opts.user)}</nav>
         <span class="spacer"></span>
         <span class="muted">${esc(opts.user.username)}${opts.user.role === "superadmin" ? " · superadmin" : ""}</span>
         <form class="inline" method="post" action="/admin/logout">
           <input type="hidden" name="_csrf" value="${esc(opts.csrf ?? "")}">
           <button class="secondary" type="submit">Log out</button>
         </form>
       </header>`
    : "";
  const flash = opts.flash?.ok
    ? `<div class="flash ok">${esc(opts.flash.ok)}</div>`
    : opts.flash?.err
      ? `<div class="flash err">${esc(opts.flash.err)}</div>`
      : "";
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(opts.title)} · QueryMesh</title><style>${STYLE}</style></head>
<body>${header}<main>${flash}${body}</main></body></html>`;
}

/**
 * Renders the registry as a checkbox tree of grantable scopes (project →
 * service → db). Currently-selected scopes are pre-checked; any selected scope
 * with no matching node is preserved under "Other". A small script disables
 * descendants once an ancestor scope is checked (a prefix already covers them).
 */
export function scopeChecklist(tree: ScopeProject[], selected: string[]): string {
  const sel = new Set(selected);
  const known = new Set<string>();
  const row = (scope: string, label: string, lvl: number): string => {
    known.add(scope);
    return `<label class="scope-row lvl${lvl}">
      <input type="checkbox" name="scopes" value="${esc(scope)}" data-scope="${esc(scope)}" ${sel.has(scope) ? "checked" : ""}>
      ${esc(label)}<code>${esc(scope)}</code></label>`;
  };

  const body = tree
    .map(
      (p) =>
        row(p.scope, p.project, 0) +
        p.services
          .map((s) => row(s.scope, s.service, 1) + s.dbs.map((d) => row(d.scope, d.db, 2)).join(""))
          .join(""),
    )
    .join("");

  const orphans = selected.filter((s) => !known.has(s));
  const orphanBlock = orphans.length
    ? `<div class="scope-row lvl0" style="margin-top:.5rem">Other (no matching connection)</div>` +
      orphans
        .map(
          (s) =>
            `<label class="scope-row lvl1"><input type="checkbox" name="scopes" value="${esc(s)}" data-scope="${esc(s)}" checked> ${esc(s)}</label>`,
        )
        .join("")
    : "";

  const empty = !tree.length && !orphans.length ? `<p class="muted">No connections yet — add connections first.</p>` : "";

  return `<div class="scope-tree" id="scopeTree">${body}${orphanBlock}${empty}</div>
  <script>(function(){
    var root = document.getElementById('scopeTree'); if(!root) return;
    var boxes = [].slice.call(root.querySelectorAll('input[type=checkbox]'));
    function segs(s){return s.split('.');}
    function isPrefix(a,b){ if(a.length>=b.length) return false; for(var i=0;i<a.length;i++){ if(a[i]!==b[i]) return false; } return true; }
    function refresh(){
      var checked = boxes.filter(function(b){return b.checked;}).map(function(b){return segs(b.dataset.scope);});
      boxes.forEach(function(b){
        var me = segs(b.dataset.scope);
        var covered = checked.some(function(c){ return isPrefix(c, me); });
        b.disabled = covered;
        b.closest('.scope-row').classList.toggle('covered', covered);
      });
    }
    boxes.forEach(function(b){ b.addEventListener('change', refresh); });
    refresh();
  })();</script>`;
}

// --- pages ----------------------------------------------------------------

export function loginPage(err?: string): string {
  return layout(
    { title: "Sign in", flash: err ? { err } : undefined },
    `<div class="center-wrap"><div class="card">
       <h1>Sign in</h1>
       <form method="post" action="/admin/login">
         <label for="u">Username</label>
         <input id="u" name="username" autocomplete="username" autofocus required>
         <label for="p">Password</label>
         <input id="p" name="password" type="password" autocomplete="current-password" required>
         <p><button type="submit">Sign in</button></p>
       </form>
     </div></div>`,
  );
}

export function changePasswordPage(user: AdminUser, csrf: string, forced: boolean, err?: string): string {
  return layout(
    { title: "Change password", user, csrf, flash: err ? { err } : undefined },
    `<h1>Change password</h1>
     ${forced ? `<div class="flash err">Your initial password was set by an administrator — please choose a new one to continue.</div>` : ""}
     <form method="post" action="/admin/account/password" class="card">
       <input type="hidden" name="_csrf" value="${esc(csrf)}">
       ${forced ? "" : `<label for="cur">Current password</label>
       <input id="cur" name="current" type="password" autocomplete="current-password" required>`}
       <label for="np">New password</label>
       <input id="np" name="password" type="password" autocomplete="new-password" required>
       <label for="cp">Confirm new password</label>
       <input id="cp" name="confirm" type="password" autocomplete="new-password" required>
       <p><button type="submit">Update password</button></p>
     </form>`,
  );
}

export function accountPage(user: AdminUser, csrf: string, key: UserKey | undefined): string {
  return layout(
    { title: "Account", user, csrf },
    `<h1>Account</h1>
     <div class="card">
       <p><strong>${esc(user.username)}</strong> · ${esc(user.role)}</p>
       ${
         key
           ? `<p class="muted">Your API key <code>${esc(key.keyId)}</code> — scopes: ${
               key.scopes.map((s) => `<code>${esc(s)}</code>`).join(" ") || "<em>none</em>"
             }${key.disabled ? ' <span class="pill off">disabled</span>' : ""}</p>
              <p class="muted">Paste your raw key into the Claude connector to authorize. If you've lost it, ask an administrator to rotate it.</p>`
           : `<p class="muted">No API key assigned yet. Ask an administrator to assign you scopes.</p>`
       }
     </div>
     <p><a class="btn secondary" href="/admin/account/password">Change password</a></p>`,
  );
}

export function usersListPage(user: AdminUser, csrf: string, users: AdminUser[]): string {
  const rows = users
    .map(
      (u) => `<tr>
        <td><a href="/admin/users/${u.id}">${esc(u.username)}</a></td>
        <td>${u.role === "superadmin" ? '<span class="pill super">superadmin</span>' : '<span class="pill">user</span>'}</td>
        <td>${u.disabled ? '<span class="pill off">disabled</span>' : "active"}${
          u.mustChangePassword ? ' <span class="pill">must change pw</span>' : ""
        }</td>
        <td class="muted">${esc(u.createdAt)}</td>
      </tr>`,
    )
    .join("");
  return layout(
    { title: "Users", user, csrf },
    `<h1>Users</h1>
     <p><a class="btn" href="/admin/users/new">+ New user</a></p>
     <table><thead><tr><th>Username</th><th>Role</th><th>Status</th><th>Created</th></tr></thead>
       <tbody>${rows || `<tr><td colspan="4" class="muted">No users yet.</td></tr>`}</tbody></table>`,
  );
}

export function newUserPage(user: AdminUser, csrf: string, tree: ScopeProject[], err?: string): string {
  return layout(
    { title: "New user", user, csrf, flash: err ? { err } : undefined },
    `<h1>New user</h1>
     <form method="post" action="/admin/users" class="card">
       <input type="hidden" name="_csrf" value="${esc(csrf)}">
       <label for="u">Username</label>
       <input id="u" name="username" required autofocus>
       <label for="p">Initial password</label>
       <input id="p" name="password" type="text" required>
       <p class="muted">The user must change this on first sign-in.</p>
       <label for="r">Role</label>
       <select id="r" name="role"><option value="user">user</option><option value="superadmin">superadmin</option></select>
       <label>Scopes (optional)</label>
       ${scopeChecklist(tree, [])}
       <p class="muted">Tick the projects, services, or databases this user may query. If any are selected, an API key is created and shown once.</p>
       <p><button type="submit">Create user</button></p>
     </form>`,
  );
}

export function userDetailPage(
  user: AdminUser,
  csrf: string,
  target: AdminUser,
  key: UserKey | undefined,
  tree: ScopeProject[],
): string {
  const isSelf = user.id === target.id;
  return layout(
    { title: target.username, user, csrf },
    `<h1>${esc(target.username)} ${
      target.role === "superadmin" ? '<span class="pill super">superadmin</span>' : '<span class="pill">user</span>'
    }${target.disabled ? ' <span class="pill off">disabled</span>' : ""}</h1>
     <p><a href="/admin/history?user=${target.id}">View query history →</a></p>

     <div class="card">
       <h2>Scopes &amp; API key</h2>
       <p class="muted">Current: ${
         key && key.scopes.length ? key.scopes.map((s) => `<code>${esc(s)}</code>`).join(" ") : "<em>none</em>"
       }${key ? ` · key <code>${esc(key.keyId)}</code>${key.disabled ? ' <span class="pill off">disabled</span>' : ""}` : ""}</p>
       <form method="post" action="/admin/users/${target.id}/scopes">
         <input type="hidden" name="_csrf" value="${esc(csrf)}">
         <label>Assign scopes (unchecking all disables the key)</label>
         ${scopeChecklist(tree, key?.scopes ?? [])}
         <p style="margin-top:.75rem"><button type="submit">Save scopes</button>
         ${
           key
             ? `<button class="secondary" type="submit" formaction="/admin/users/${target.id}/rotate-key">Rotate key</button>`
             : ""
         }</p>
       </form>
     </div>

     <div class="card">
       <h2>Password</h2>
       <form method="post" action="/admin/users/${target.id}/reset-password">
         <input type="hidden" name="_csrf" value="${esc(csrf)}">
         <label for="rp">Set new initial password</label>
         <input id="rp" name="password" type="text" required>
         <p class="muted">The user must change it on next sign-in.</p>
         <p><button type="submit">Reset password</button></p>
       </form>
     </div>

     <div class="card">
       <h2>Status</h2>
       ${
         isSelf
           ? `<p class="muted">You can't disable your own account.</p>`
           : `<form method="post" action="/admin/users/${target.id}/disabled">
                <input type="hidden" name="_csrf" value="${esc(csrf)}">
                <input type="hidden" name="disabled" value="${target.disabled ? "0" : "1"}">
                <button class="${target.disabled ? "secondary" : "danger"}" type="submit">${
                  target.disabled ? "Re-enable user" : "Disable user"
                }</button>
              </form>`
       }
     </div>
     <p><a href="/admin/users">← All users</a></p>`,
  );
}

export function rawKeyPage(user: AdminUser, csrf: string, username: string, rawKey: string): string {
  return layout(
    { title: "API key", user, csrf },
    `<h1>API key for ${esc(username)}</h1>
     <div class="flash ok">This is shown <strong>once</strong>. Copy it now — it can't be retrieved later (only its hash is stored).</div>
     <div class="keybox">${esc(rawKey)}</div>
     <p class="muted">The user pastes this into the Claude connector's authorization page.</p>
     <p><a class="btn" href="/admin/users">Done</a></p>`,
  );
}

export function connectionsListPage(user: AdminUser, csrf: string, conns: ConnectionRow[]): string {
  const rows = conns
    .map(
      (c) => `<tr>
        <td class="mono"><a href="/admin/connections/${c.id}">${esc(c.project)}/${esc(c.service)}/${esc(c.db_name)}</a></td>
        <td>${esc(c.engine)}</td>
        <td class="mono">${esc(c.secret_ref)}</td>
        <td>${c.hasSecret ? "✓ creds" : '<span class="pill off">no creds</span>'}${c.pii ? ' <span class="pill">PII</span>' : ""}</td>
      </tr>`,
    )
    .join("");
  return layout(
    { title: "Connections", user, csrf },
    `<h1>Connections</h1>
     <p><a class="btn" href="/admin/connections/new">+ New connection</a></p>
     <table><thead><tr><th>Path</th><th>Engine</th><th>Secret ref</th><th>Status</th></tr></thead>
       <tbody>${rows || `<tr><td colspan="4" class="muted">No connections yet.</td></tr>`}</tbody></table>`,
  );
}

export function connectionFormPage(
  user: AdminUser,
  csrf: string,
  conn: ConnectionRow | undefined,
  err?: string,
): string {
  const editing = Boolean(conn);
  const v = (x: unknown) => esc(x ?? "");
  return layout(
    { title: editing ? "Edit connection" : "New connection", user, csrf, flash: err ? { err } : undefined },
    `<h1>${editing ? "Edit" : "New"} connection</h1>
     <form method="post" action="/admin/connections${editing ? `/${conn!.id}` : ""}" class="card">
       <input type="hidden" name="_csrf" value="${esc(csrf)}">
       <label>Project</label><input name="project" value="${v(conn?.project)}" ${editing ? "readonly" : ""} required>
       <label>Service</label><input name="service" value="${v(conn?.service)}" ${editing ? "readonly" : ""} required>
       <label>Database name</label><input name="db_name" value="${v(conn?.db_name)}" ${editing ? "readonly" : ""} required>
       ${editing ? '<p class="muted">Path is the identity and can\'t be changed — delete and recreate to move it.</p>' : ""}
       <label>Engine</label>
       <select name="engine">
         <option value="mysql" ${conn?.engine === "mysql" ? "selected" : ""}>mysql</option>
         <option value="mongo" ${conn?.engine === "mongo" ? "selected" : ""}>mongo</option>
       </select>
       <label>Description</label><input name="description" value="${v(conn?.description)}">
       <label><input type="checkbox" name="pii" value="1" ${conn?.pii ? "checked" : ""}> Contains PII</label>
       <label>Secret ref <span class="muted">(optional)</span></label>
       <input name="secret_ref" value="${v(conn?.secret_ref)}" placeholder="${editing ? v(conn?.secret_ref) : "defaults to project/service/db"}">
       <p class="muted">Leave blank to use <code>project/service/db</code>. Set the same value on multiple connections only if they should <strong>share one credential</strong> (same server + user + password).</p>

       <h2>Limits (optional)</h2>
       <label>Max rows</label><input name="max_rows" type="number" min="1" value="${v(conn?.limits?.maxRows)}" placeholder="5000">
       <label>Timeout (ms)</label><input name="timeout_ms" type="number" min="1" value="${v(conn?.limits?.timeoutMs)}" placeholder="10000">

       <h2>Tenancy (optional)</h2>
       <label>Param name</label><input name="tenancy_param" value="${v(conn?.tenancy?.paramName)}" placeholder="institute_id">
       <label>Allowlist (comma-separated)</label><input name="tenancy_allowlist" value="${v(conn?.tenancy?.allowlist?.join(", "))}">

       <h2>Credentials ${editing ? "(leave blank to keep existing)" : ""}</h2>
       <p class="muted">Stored in node_secrets for the secret ref above.${
         editing ? (conn!.hasSecret ? " Credentials are currently set." : " No credentials set yet.") : ""
       }</p>
       <label>Host</label><input name="host" ${editing ? "" : "required"}>
       <label>Port</label><input name="port" type="number" min="1" placeholder="3306">
       <label>User (read-only)</label><input name="db_user">
       <label>Password</label><input name="db_password" type="password" autocomplete="new-password">
       <label>Default database/schema</label><input name="db_database">

       <p><button type="submit">${editing ? "Save changes" : "Create connection"}</button></p>
     </form>
     ${
       editing
         ? `<form method="post" action="/admin/connections/${conn!.id}/delete"
              onsubmit="return confirm('Delete ${v(conn?.project)}/${v(conn?.service)}/${v(conn?.db_name)}?');">
              <input type="hidden" name="_csrf" value="${esc(csrf)}">
              <button class="danger" type="submit">Delete connection</button>
            </form>`
         : ""
     }
     <p><a href="/admin/connections">← All connections</a></p>`,
  );
}

export interface HistoryView {
  rows: HistoryRow[];
  total: number;
  limit: number;
  offset: number;
  subjectLabel?: string; // set when a superadmin views another user's history
  subjectUserId?: number;
}

export function historyPage(user: AdminUser, csrf: string, h: HistoryView): string {
  const rows = h.rows
    .map(
      (r) => `<tr>
        <td class="muted mono">${esc(r.ts)}</td>
        <td class="mono">${esc([r.project, r.service, r.db_name].filter(Boolean).join("/") || "—")}</td>
        <td>${esc(r.tool)}</td>
        <td>${statusPill(r.status)}${r.denial_reason ? ` <span class="muted">${esc(r.denial_reason)}</span>` : ""}</td>
        <td class="right">${r.row_count ?? "—"}</td>
        <td class="right">${r.execution_time_ms != null ? `${r.execution_time_ms} ms` : "—"}</td>
        <td class="mono" style="max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(r.query_text ?? "")}</td>
      </tr>`,
    )
    .join("");
  const base = h.subjectUserId ? `/admin/history?user=${h.subjectUserId}&` : "/admin/history?";
  const prev = h.offset > 0 ? `<a href="${base}offset=${Math.max(0, h.offset - h.limit)}">← Newer</a>` : "";
  const next = h.offset + h.limit < h.total ? `<a href="${base}offset=${h.offset + h.limit}">Older →</a>` : "";
  return layout(
    { title: "History", user, csrf },
    `<h1>${h.subjectLabel ? `History — ${esc(h.subjectLabel)}` : "My query history"}</h1>
     <p class="muted">${h.total} record(s).</p>
     <table><thead><tr><th>Time</th><th>Source</th><th>Tool</th><th>Status</th><th class="right">Rows</th><th class="right">Time</th><th>Query</th></tr></thead>
       <tbody>${rows || `<tr><td colspan="7" class="muted">No history yet.</td></tr>`}</tbody></table>
     <p>${prev} ${next}</p>`,
  );
}

function statusPill(status: string): string {
  const cls = status === "success" ? "" : "off";
  return `<span class="pill ${cls}">${esc(status)}</span>`;
}
