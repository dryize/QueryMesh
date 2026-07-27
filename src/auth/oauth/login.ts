import type { Request, Response } from "express";
import type { ConfigStore } from "../../store/config-store.js";
import type { QueryMeshOAuthProvider } from "./provider.js";

interface LoginView {
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scopes: string[];
  resource: string;
  error?: string;
}

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Minimal consent/login page: the user pastes a QueryMesh API key to authorize. */
export function renderLoginPage(v: LoginView): string {
  const hidden = (name: string, value: string) =>
    `<input type="hidden" name="${name}" value="${esc(value)}">`;
  const scopeList = v.scopes.length
    ? `<ul>${v.scopes.map((s) => `<li><code>${esc(s)}</code></li>`).join("")}</ul>`
    : `<p>the scopes tied to your key</p>`;
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize QueryMesh</title>
<style>
 body{font:15px/1.5 system-ui,sans-serif;max-width:26rem;margin:3rem auto;padding:0 1rem;color:#111}
 h1{font-size:1.25rem} code{background:#f2f2f2;padding:.1em .35em;border-radius:4px}
 label{display:block;margin:.75rem 0 .25rem;font-weight:600}
 input[type=password]{width:100%;padding:.55rem;border:1px solid #ccc;border-radius:6px;box-sizing:border-box}
 button{margin-top:1rem;width:100%;padding:.6rem;border:0;border-radius:6px;background:#111;color:#fff;font-size:1rem;cursor:pointer}
 .err{background:#fde8e8;color:#9b1c1c;padding:.5rem .75rem;border-radius:6px}
 .muted{color:#666;font-size:.85rem}
</style></head><body>
<h1>Authorize <em>${esc(v.clientName)}</em></h1>
<p><strong>${esc(v.clientName)}</strong> is requesting read-only access to QueryMesh data for:</p>
${scopeList}
${v.error ? `<p class="err">${esc(v.error)}</p>` : ""}
<form method="post" action="/oauth/login">
 ${hidden("client_id", v.clientId)}
 ${hidden("redirect_uri", v.redirectUri)}
 ${hidden("code_challenge", v.codeChallenge)}
 ${hidden("state", v.state)}
 ${hidden("scopes", v.scopes.join(" "))}
 ${hidden("resource", v.resource)}
 <label for="api_key">QueryMesh API key</label>
 <input id="api_key" type="password" name="api_key" autocomplete="off" autofocus required>
 <button type="submit">Authorize</button>
</form>
<p class="muted">The token issued is bound to this key's scopes. It is never stored by the client in plaintext beyond the OAuth session.</p>
</body></html>`;
}

/**
 * Handles the login form POST: validates the API key, re-checks the redirect_uri
 * against the registered client, mints a one-time code, and redirects back.
 */
export function buildLoginHandler(provider: QueryMeshOAuthProvider, config: ConfigStore) {
  return async (req: Request, res: Response): Promise<void> => {
    const b = req.body as Record<string, string>;
    const view: LoginView = {
      clientId: b.client_id ?? "",
      clientName: b.client_id ?? "",
      redirectUri: b.redirect_uri ?? "",
      codeChallenge: b.code_challenge ?? "",
      state: b.state ?? "",
      scopes: (b.scopes ?? "").split(" ").filter(Boolean),
      resource: b.resource ?? "",
    };

    // The redirect_uri must belong to the registered client (defense against
    // an attacker POSTing a forged redirect straight to this endpoint).
    const client = await provider.clientsStore.getClient(view.clientId);
    if (!client || !client.redirect_uris.includes(view.redirectUri)) {
      res.status(400).send("Invalid client or redirect_uri.");
      return;
    }

    const principal = config.resolveKey(b.api_key ?? "");
    if (!principal) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.status(401).send(renderLoginPage({ ...view, clientName: client.client_name ?? view.clientId, error: "Invalid API key." }));
      return;
    }

    const code = await provider.createAuthorizationCode({
      clientId: view.clientId,
      keyId: principal.keyId,
      codeChallenge: view.codeChallenge,
      redirectUri: view.redirectUri,
      scopes: principal.scopes,
      resource: view.resource,
    });

    const target = new URL(view.redirectUri);
    target.searchParams.set("code", code);
    if (view.state) target.searchParams.set("state", view.state);
    res.redirect(302, target.href);
  };
}
