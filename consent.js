// Consent page logic. No imports, no network of its own: the supabase client is injected.
// Every string from outside goes to the page with textContent only.

const ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
const ALLOWED_ORIGIN = "https://claude.ai";
const CONFIRM = "If that address can sign in, a link is on its way. Open it in this browser.";
const GENERIC_ERROR = "Something went wrong. Start again from the application you came from.";

// The return addresses this page follows: claude.ai always, plus at most one extra https origin from the deploy-written
// config.js (`allowedOrigins`, hlxsystem T13: the origin of the callback Grok Bot showed). Anything else in the config
// (more than one extra, a path, http, a wildcard, user info, a non-array) adds nothing: only claude.ai stays allowed.
let ORIGINS = [ALLOWED_ORIGIN];

// Sign out this page's own session only. supabase-js defaults to scope 'global', which revokes the refresh
// token of every session the user has, every approved connector included (supabase.com/docs/guides/auth/signout,
// read 2026-12-18): one connector's consent then dropped the others within the hour.
export const SIGN_OUT = Object.freeze({ scope: "local" });

export function extraOrigin(value) {
  if (typeof value !== "string" || value.length > 200 || /[\s*]/.test(value)) return null;
  let u;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.origin !== value) return null;
  return u.origin === ALLOWED_ORIGIN ? null : u.origin;
}

// Sets the allowed origins from a config object; returns them. Called once at start with window.HLX_CONFIG.
export function configureOrigins(config) {
  const list = config && Array.isArray(config.allowedOrigins) ? config.allowedOrigins : [];
  const extra = list.length === 1 ? extraOrigin(list[0]) : null;
  ORIGINS = extra === null ? [ALLOWED_ORIGIN] : [ALLOWED_ORIGIN, extra];
  return [...ORIGINS];
}

function hostOf(href) {
  return new URL(href).host;
}
const EARLIER_NAME = "An application you approved before";
const EARLIER_SCOPE = "Not shown for an earlier approval";

// Strips bidi controls and other control characters, and replaces lone surrogates.
export function clean(value, max = 300) {
  let s = typeof value === "string" ? value : value == null ? "" : String(value);
  s = s.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, "");
  if (typeof s.toWellFormed === "function") s = s.toWellFormed();
  return s.length > max ? s.slice(0, max) + "…" : s;
}

export function safeRedirect(value) {
  if (typeof value !== "string") return null;
  let u;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  return ORIGINS.includes(u.origin) ? u.href : null;
}

export function authorizationId(location) {
  const id = new URLSearchParams(location.search).get("authorization_id");
  return id !== null && ID_RE.test(id) ? id : null;
}

function refusal(text) {
  return { state: "refused", text, details: null, actions: [] };
}

function pageUrl(location) {
  return location.origin + location.pathname + location.search;
}

// Decides what the page shows first. `top` and `self` are window.top and window.self.
export async function flow(client, location, top, self) {
  if (top !== self) return refusal("This page cannot run inside another page.");
  const id = authorizationId(location);
  if (id === null) return refusal("This sign-in request is missing or invalid. Start again from the application you came from.");

  let user = null;
  try {
    const { data } = await client.auth.getUser();
    user = data?.user ?? null;
  } catch {
    user = null;
  }
  if (!user) {
    return { state: "signin", text: "Sign in to continue.", details: null, actions: [{ id: "signin", label: "Email me a sign-in link" }] };
  }

  let res;
  try {
    res = await client.auth.oauth.getAuthorizationDetails(id);
  } catch {
    return refusal(GENERIC_ERROR);
  }
  if (!res || res.error || !res.data) return refusal(GENERIC_ERROR);
  const d = res.data;
  if (typeof d.authorization_id !== "string" || d.authorization_id === "") {
    // An earlier consent: the SDK returns only {redirect_url}, which carries a live authorization code.
    // No client name or scope exists here, so show fixed text and the address without query or code.
    const pending = safeRedirect(d.redirect_url);
    if (pending === null) return refusal("This request was already handled, and its return address was not accepted. Close this page.");
    const u = new URL(pending);
    return {
      state: "consent",
      earlier: true,
      pending,
      text: `You approved this application before. Continue to return to ${hostOf(pending)}.`,
      details: {
        name: EARLIER_NAME,
        redirect: clean(u.origin + u.pathname, 500),
        scope: EARLIER_SCOPE,
      },
      actions: [
        { id: "approve", label: "Approve" },
        { id: "deny", label: "Deny" },
      ],
    };
  }
  const scope = Array.isArray(d.scope) ? d.scope.join(" ") : d.scope;
  return {
    state: "consent",
    text: "Allow this app to connect?",
    details: {
      name: clean(d.client?.name),
      redirect: clean(d.redirect_uri ?? d.redirect_url, 500),
      scope: clean(scope, 300),
    },
    actions: [
      { id: "approve", label: "Approve" },
      { id: "deny", label: "Deny" },
    ],
  };
}

// Sends the magic link. Same answer whether or not the address exists; never creates users.
export async function signIn(client, location, email) {
  const address = typeof email === "string" ? email.trim() : "";
  if (address.length < 3 || address.length > 254 || !address.includes("@")) {
    return { state: "signin", text: "Enter a valid email address.", details: null, actions: [{ id: "signin", label: "Email me a sign-in link" }] };
  }
  try {
    await client.auth.signInWithOtp({
      email: address,
      options: { shouldCreateUser: false, emailRedirectTo: pageUrl(location) },
    });
  } catch {
    // Same message either way.
  }
  return { state: "sent", text: CONFIRM, details: null, actions: [] };
}

// Approve or Deny, then sign out. `redirect` is set only for a URL on an allowed origin.
export async function decide(client, id, choice) {
  if (!ID_RE.test(id) || (choice !== "approve" && choice !== "deny")) return refusal(GENERIC_ERROR);
  let res;
  try {
    // skipBrowserRedirect: the SDK would otherwise navigate to whatever URL it is given.
    res = choice === "approve"
      ? await client.auth.oauth.approveAuthorization(id, { skipBrowserRedirect: true })
      : await client.auth.oauth.denyAuthorization(id, { skipBrowserRedirect: true });
  } catch {
    res = { error: true };
  }
  try {
    await client.auth.signOut(SIGN_OUT);
  } catch {
    // Nothing is persisted; ignore.
  }
  if (!res || res.error) return refusal(GENERIC_ERROR);
  const redirect = safeRedirect(res.data?.redirect_url);
  if (redirect === null) return { ...refusal("The request finished, but the return address was not accepted. Close this page."), redirect: null };
  return {
    state: "done",
    text: `${choice === "approve" ? "Approved" : "Denied"}. Returning to ${hostOf(redirect)}.`,
    details: null,
    actions: [],
    redirect,
  };
}
// Approve or Deny on an earlier consent: no SDK decision call. Approve signs out, then follows the
// pending redirect if it passes the origin check; Deny signs out and follows nothing.
export async function decideEarlier(client, pending, choice) {
  if (choice !== "approve" && choice !== "deny") return refusal(GENERIC_ERROR);
  try {
    await client.auth.signOut(SIGN_OUT);
  } catch {
    // Nothing is persisted; ignore.
  }
  if (choice === "deny") return { state: "done", text: "Denied. You can close this page.", details: null, actions: [] };
  const redirect = safeRedirect(pending);
  if (redirect === null) return { ...refusal("The return address was not accepted. Close this page."), redirect: null };
  return { state: "done", text: `Returning to ${hostOf(redirect)}.`, details: null, actions: [], redirect };
}

// Thin renderer: textContent and the hidden flag only.
export function render(view, doc) {
  const set = (id, text) => { doc.getElementById(id).textContent = text; };
  const show = (id, on) => { doc.getElementById(id).hidden = !on; };
  set("title", view.state === "refused" ? "Cannot continue" : "Sign in to HarnessLX");
  set("message", view.text);
  show("details", view.details !== null);
  if (view.details) {
    set("d-name", view.details.name);
    set("d-redirect", view.details.redirect);
    set("d-scope", view.details.scope);
  }
  const ids = new Set(view.actions.map((a) => a.id));
  show("signin", ids.has("signin"));
  show("actions", ids.has("approve"));
  for (const a of view.actions) {
    const el = doc.getElementById(a.id);
    if (el && a.id !== "signin") el.textContent = a.label;
  }
}

// Wires the page. Called from index.html's module script only.
export async function boot(client, win, doc) {
  let current = null;
  const apply = (view) => {
    current = view;
    render(view, doc);
    if (view.redirect) win.location.assign(view.redirect);
  };
  // One call at a time: the buttons are disabled while a call runs and clicks meanwhile are ignored;
  // after a finished decision they stay disabled.
  let busy = false;
  const lock = (on) => {
    busy = on;
    for (const b of ["approve", "deny", "send"]) doc.getElementById(b).disabled = on;
  };
  const once = async (work) => {
    if (busy) return;
    lock(true);
    try {
      apply(await work());
    } finally {
      lock(current?.state === "done");
    }
  };
  const id = authorizationId(win.location);
  doc.getElementById("signin").addEventListener("submit", (e) => {
    e.preventDefault();
    return once(() => signIn(client, win.location, doc.getElementById("email").value));
  });
  for (const choice of ["approve", "deny"]) {
    doc.getElementById(choice).addEventListener("click", () =>
      once(() => (current?.earlier ? decideEarlier(client, current.pending, choice) : decide(client, id ?? "", choice))));
  }
  await once(() => flow(client, win.location, win.top, win.self));
}

// Nothing is persisted. The implicit flow is set explicitly (no PKCE code verifier to lose across the
// magic link) so the page does not depend on the library default.
export const CLIENT_OPTIONS = { auth: { persistSession: false, flowType: "implicit" } };

// Auto-start in a browser only: needs the config and the supabase-js script from index.html.
if (typeof document !== "undefined" && globalThis.HLX_CONFIG && globalThis.supabase) {
  const { url, publishableKey } = globalThis.HLX_CONFIG;
  configureOrigins(globalThis.HLX_CONFIG);
  const client = globalThis.supabase.createClient(url, publishableKey, CLIENT_OPTIONS);
  boot(client, globalThis, document);
}
