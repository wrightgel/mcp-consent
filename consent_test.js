import { boot, clean, CLIENT_OPTIONS, configureOrigins, decide, decideEarlier, extraOrigin, flow, render, safeRedirect, signIn } from "./consent.js";

function eq(a, b, msg = "") {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg} expected ${JSON.stringify(b)} got ${JSON.stringify(a)}`);
}
function ok(v, msg) {
  if (!v) throw new Error(msg);
}

function loc(search = "?authorization_id=abc_123-XYZ", origin = "https://pages.example", pathname = "/consent/") {
  return { search, origin, pathname, assign() {} };
}

// A fake supabase client that records every call.
function fakeClient({ user = { id: "u" }, details = null, result = null, throws = false } = {}) {
  const calls = [];
  const client = {
    calls,
    auth: {
      getUser: () => { calls.push(["getUser"]); return Promise.resolve({ data: { user }, error: null }); },
      signInWithOtp: (a) => { calls.push(["signInWithOtp", a]); return Promise.resolve({ data: {}, error: null }); },
      signOut: (o) => { calls.push(["signOut", o]); return Promise.resolve({ error: null }); },
      oauth: {
        getAuthorizationDetails: (id) => {
          calls.push(["getAuthorizationDetails", id]);
          return Promise.resolve({ data: details ?? { authorization_id: "abc_123-XYZ", client: { name: "Claude" }, redirect_uri: "https://claude.ai/api/mcp/auth_callback", scope: "openid" }, error: null });
        },
        approveAuthorization: (id, o) => {
          calls.push(["approveAuthorization", id, o]);
          if (throws) return Promise.reject(new Error("x"));
          return Promise.resolve({ data: result ?? { redirect_url: "https://claude.ai/cb?code=1" }, error: null });
        },
        denyAuthorization: (id, o) => {
          calls.push(["denyAuthorization", id, o]);
          return Promise.resolve({ data: result ?? { redirect_url: "https://claude.ai/cb?error=access_denied" }, error: null });
        },
      },
    },
  };
  return client;
}

function fakeDoc() {
  const els = new Map();
  const make = () => ({
    textContent: "",
    hidden: false,
    set innerHTML(_v) { throw new Error("innerHTML used"); },
    set outerHTML(_v) { throw new Error("outerHTML used"); },
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    value: "",
  });
  return {
    els,
    getElementById(id) {
      if (!els.has(id)) els.set(id, make());
      return els.get(id);
    },
  };
}

const top = {};
const NOT_TOP = {};

Deno.test("refuses a bad authorization_id", async () => {
  const bad = ["", "?authorization_id=", "?authorization_id=a b", "?authorization_id=<x>", "?authorization_id=../x", "?authorization_id=" + "a".repeat(201), "?other=1", "?authorization_id=a%00b"];
  for (const s of bad) {
    const c = fakeClient();
    const v = await flow(c, loc(s), top, top);
    eq(v.state, "refused", s);
    eq(c.calls.length, 0, `no SDK call for ${s}`);
  }
  eq((await flow(fakeClient(), loc("?authorization_id=" + "a".repeat(200)), top, top)).state, "consent");
});

Deno.test("refuses to run framed", async () => {
  const c = fakeClient();
  const v = await flow(c, loc(), NOT_TOP, top);
  eq(v.state, "refused");
  eq(c.calls.length, 0);
});

Deno.test("keeps the authorization_id through sign-in", async () => {
  const c = fakeClient({ user: null });
  const v = await flow(c, loc(), top, top);
  eq(v.state, "signin");
  const sent = await signIn(c, { ...loc(), hash: "#access_token=zzz" }, " me@example.com ");
  eq(sent.state, "sent");
  const call = c.calls.find((x) => x[0] === "signInWithOtp")[1];
  eq(call.email, "me@example.com");
  eq(call.options.emailRedirectTo, "https://pages.example/consent/?authorization_id=abc_123-XYZ");
});

Deno.test("sign-in does not create users", async () => {
  const c = fakeClient({ user: null });
  await signIn(c, loc(), "someone@example.com");
  eq(c.calls.find((x) => x[0] === "signInWithOtp")[1].options.shouldCreateUser, false);
  // same message for a failure and a success
  const failing = fakeClient({ user: null });
  failing.auth.signInWithOtp = () => Promise.reject(new Error("no such user"));
  const a = await signIn(failing, loc(), "x@example.com");
  const b = await signIn(c, loc(), "x@example.com");
  eq(a.text, b.text);
  eq((await signIn(c, loc(), "nope")).state, "signin");
});

Deno.test("never auto-follows an earlier consent", async () => {
  // For an earlier consent the SDK returns only {redirect_url}, which carries a live code.
  // The page must ask first, never show the code, and make no approve/deny SDK call.
  const old = "https://claude.ai/cb?code=old&state=s1";
  const c = fakeClient({ details: { redirect_url: old } });
  const v = await flow(c, loc(), top, top);
  eq(v.state, "consent");
  eq(v.earlier, true);
  eq(v.actions.map((a) => a.id), ["approve", "deny"]);
  ok(!c.calls.some((x) => x[0].startsWith("approve") || x[0].startsWith("deny")), "no decision made");
  ok(!("redirect" in v), "no redirect in the view");
  eq(v.pending, old);
  eq(v.details.redirect, "https://claude.ai/cb");
  ok(v.details.name !== "", "fixed app label");
  const doc = fakeDoc();
  render(v, doc);
  for (const [id, el] of doc.els) ok(!/code=|old|state=/.test(el.textContent), `code not displayed in ${id}`);
  eq(doc.els.get("actions").hidden, false);

  // Not a claude.ai return address: refused, nothing to follow.
  const bad = await flow(fakeClient({ details: { redirect_url: "https://evil.example/cb?code=1" } }), loc(), top, top);
  eq(bad.state, "refused");
  ok(!("pending" in bad), "no pending redirect");

  // Through boot: no navigation until a click; Approve signs out then follows; Deny follows nothing.
  for (const choice of ["approve", "deny"]) {
    const bc = fakeClient({ details: { redirect_url: old } });
    const bdoc = fakeDoc();
    const assigned = [];
    const win = { location: { ...loc(), assign: (u) => assigned.push(u) }, top, self: top };
    await boot(bc, win, bdoc);
    eq(assigned, [], "no redirect before the click");
    ok(!bc.calls.some((x) => x[0].startsWith("approve") || x[0].startsWith("deny")), "no decision call");
    await bdoc.getElementById(choice).listeners.click();
    ok(!bc.calls.some((x) => x[0].startsWith("approve") || x[0].startsWith("deny")), "no decision call after click");
    eq(bc.calls[bc.calls.length - 1], ["signOut", { scope: "local" }]);
    eq(assigned, choice === "approve" ? [old] : [], choice);
  }
});

Deno.test("createClient options keep nothing and use the implicit flow", async () => {
  eq(CLIENT_OPTIONS.auth.persistSession, false);
  eq(CLIENT_OPTIONS.auth.flowType, "implicit");
  // The browser auto-start passes exactly these options.
  const seen = [];
  globalThis.document = fakeDoc();
  globalThis.HLX_CONFIG = { url: "https://project.example", publishableKey: "pk" };
  globalThis.supabase = { createClient: (u, k, o) => { seen.push(o); return fakeClient(); } };
  globalThis.location = loc("");
  try {
    await import("./consent.js?autostart");
  } finally {
    delete globalThis.document;
    delete globalThis.HLX_CONFIG;
    delete globalThis.supabase;
    delete globalThis.location;
  }
  eq(seen.length, 1);
  eq(seen[0].auth.persistSession, false);
  eq(seen[0].auth.flowType, "implicit");
});

Deno.test("approve and deny skip the SDK redirect and sign out", async () => {
  for (const choice of ["approve", "deny"]) {
    const c = fakeClient();
    const v = await decide(c, "abc", choice);
    eq(v.state, "done");
    eq(c.calls[0][2], { skipBrowserRedirect: true });
    eq(c.calls[c.calls.length - 1], ["signOut", { scope: "local" }]);
    ok(v.redirect.startsWith("https://claude.ai/"));
  }
  const c = fakeClient({ throws: true });
  const v = await decide(c, "abc", "approve");
  eq(v.state, "refused");
  ok(c.calls.some((x) => x[0] === "signOut"), "still signs out");
  eq((await decide(fakeClient(), "bad id", "approve")).state, "refused");
  eq((await decide(fakeClient(), "abc", "other")).state, "refused");
});

Deno.test("refuses a redirect_url outside claude.ai", async () => {
  const hostile = [
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "http://claude.ai/cb",
    "//evil.example/cb",
    "https://claude.ai.evil.example/cb",
    "https://evil.example/https://claude.ai/",
    "https://claude.ai@evil.example/",
    "",
    null,
    undefined,
    42,
  ];
  for (const r of hostile) {
    eq(safeRedirect(r), null, String(r));
    const c = fakeClient({ result: { redirect_url: r } });
    const v = await decide(c, "abc", "approve");
    eq(v.state, "refused", String(r));
    eq(v.redirect, null);
    ok(c.calls.some((x) => x[0] === "signOut"));
  }
  eq(safeRedirect("https://claude.ai/api/mcp/auth_callback?code=1"), "https://claude.ai/api/mcp/auth_callback?code=1");
});

Deno.test("renders hostile client details as text", async () => {
  const name = "<img src=x onerror=alert(1)>‮evil\uD800";
  const c = fakeClient({ details: { authorization_id: "abc_123-XYZ", client: { name }, redirect_uri: "https://claude.ai/<b>x</b>", scope: ["a", "<i>b</i>"] } });
  const v = await flow(c, loc(), top, top);
  eq(v.state, "consent");
  ok(!v.details.name.includes("‮"), "bidi override removed");
  ok(v.details.name.includes("<img src=x onerror=alert(1)>"), "markup kept as plain text");
  ok(v.details.name.isWellFormed(), "lone surrogate replaced");
  const doc = fakeDoc();
  render(v, doc); // the fake throws on any innerHTML/outerHTML assignment
  eq(doc.els.get("d-name").textContent, v.details.name);
  eq(doc.els.get("d-scope").textContent, "a <i>b</i>");
  eq(doc.els.get("details").hidden, false);
  eq(doc.els.get("actions").hidden, false);
  eq(doc.els.get("signin").hidden, true);
  eq(clean("a\u0000b‪c"), "abc");
  eq(clean("x".repeat(400)).length, 301);
});

Deno.test("boot renders the refusal and never calls the SDK for a missing id", async () => {
  const c = fakeClient();
  const doc = fakeDoc();
  const win = { location: loc(""), top, self: top };
  await boot(c, win, doc);
  eq(c.calls.length, 0);
  eq(doc.els.get("title").textContent, "Cannot continue");
  eq(doc.els.get("details").hidden, true);
});

Deno.test("boot: one call at a time, buttons disabled while it runs and after a decision", async () => {
  const c = fakeClient();
  let release;
  const gate = new Promise((r) => { release = r; });
  const approve = c.auth.oauth.approveAuthorization;
  c.auth.oauth.approveAuthorization = async (id, o) => { await gate; return approve(id, o); };
  const doc = fakeDoc();
  const win = { location: loc(), top, self: top };
  await boot(c, win, doc);
  eq(doc.els.get("approve").disabled, false);
  const first = doc.getElementById("approve").listeners.click();
  eq(doc.els.get("approve").disabled, true);
  eq(doc.els.get("deny").disabled, true);
  eq(doc.els.get("send").disabled, true);
  await doc.getElementById("approve").listeners.click();
  await doc.getElementById("deny").listeners.click();
  release();
  await first;
  eq(c.calls.filter((k) => k[0] === "approveAuthorization").length, 1);
  eq(c.calls.filter((k) => k[0] === "denyAuthorization").length, 0);
  eq(doc.els.get("approve").disabled, true, "stays disabled after a decision");
});

Deno.test("boot: a refused decision re-enables the buttons; sign-in is guarded too", async () => {
  const c = fakeClient({ throws: true });
  const doc = fakeDoc();
  await boot(c, { location: loc(), top, self: top }, doc);
  await doc.getElementById("approve").listeners.click();
  eq(doc.els.get("title").textContent, "Cannot continue");
  eq(doc.els.get("approve").disabled, false);
  const s = fakeClient({ user: null });
  let release;
  const gate = new Promise((r) => { release = r; });
  const otp = s.auth.signInWithOtp;
  s.auth.signInWithOtp = async (a) => { await gate; return otp(a); };
  const sdoc = fakeDoc();
  await boot(s, { location: loc(), top, self: top }, sdoc);
  sdoc.getElementById("email").value = "a@b.c";
  const ev = { preventDefault() {} };
  const first = sdoc.getElementById("signin").listeners.submit(ev);
  eq(sdoc.els.get("send").disabled, true);
  await sdoc.getElementById("signin").listeners.submit(ev);
  release();
  await first;
  eq(s.calls.filter((k) => k[0] === "signInWithOtp").length, 1);
  eq(sdoc.els.get("send").disabled, false);
});

// hlxsystem T13: claude.ai plus only one extra origin, the one the deploy writes into config.js (allowedOrigins).
const GROK = "https://callback.example";

Deno.test("allows claude.ai plus only one extra origin from the config", async () => {
  try {
    eq(configureOrigins({ allowedOrigins: [GROK] }), ["https://claude.ai", GROK]);
    eq(safeRedirect(GROK + "/oauth/callback?code=1"), GROK + "/oauth/callback?code=1");
    eq(safeRedirect("https://claude.ai/api/mcp/auth_callback?code=1"), "https://claude.ai/api/mcp/auth_callback?code=1");
    for (const r of ["https://other.example/cb", "http://callback.example/cb", "https://evil.callback.example/cb",
      "https://callback.example.evil.example/cb", "https://callback.example:8443/cb", "https://user@callback.example/cb"]) {
      eq(safeRedirect(r), null, r);
    }
    const c = fakeClient({ result: { redirect_url: GROK + "/cb?code=2" } });
    const v = await decide(c, "abc", "approve");
    eq(v.state, "done");
    eq(v.redirect, GROK + "/cb?code=2");
    ok(v.text.includes("callback.example"), "names the host it returns to");
    const e = await decideEarlier(fakeClient(), GROK + "/cb?code=3", "approve");
    eq(e.redirect, GROK + "/cb?code=3");
    const old = await flow(fakeClient({ details: { redirect_url: GROK + "/cb?code=4" } }), loc(), top, top);
    eq(old.state, "consent");
    eq(old.details.redirect, GROK + "/cb");

    // Two extras: neither is allowed, only claude.ai.
    eq(configureOrigins({ allowedOrigins: [GROK, "https://second.example"] }), ["https://claude.ai"]);
    eq(safeRedirect(GROK + "/cb"), null);
    eq(safeRedirect("https://second.example/cb"), null);
    // Anything that is not exactly one https origin adds nothing.
    for (const bad of [["http://callback.example"], [GROK + "/cb"], [GROK + "/"], ["https://*.example"], ["*"],
      ["https://u:p@callback.example"], [" " + GROK], ["javascript:alert(1)"], [42], [null], [""], [GROK + "#x"],
      ["https://claude.ai"]]) {
      eq(configureOrigins({ allowedOrigins: bad }), ["https://claude.ai"], JSON.stringify(bad));
      eq(safeRedirect("https://callback.example/cb"), null, JSON.stringify(bad));
    }
    for (const cfg of [{}, { allowedOrigins: GROK }, { allowedOrigins: {} }, null, undefined]) {
      eq(configureOrigins(cfg), ["https://claude.ai"], JSON.stringify(cfg));
    }
    eq(extraOrigin(GROK), GROK);
    eq(extraOrigin("https://claude.ai"), null);
  } finally {
    configureOrigins({});
  }
  eq(safeRedirect(GROK + "/cb"), null, "reset to claude.ai only");
});

Deno.test("every sign-out is local, never global: connectors keep their refresh tokens", async () => {
  const runs = [];
  for (const choice of ["approve", "deny"]) {
    const a = fakeClient(); await decide(a, "abc", choice); runs.push(a);
    const b = fakeClient(); await decideEarlier(b, "https://claude.ai/api/mcp/auth_callback?code=x", choice); runs.push(b);
  }
  const t = fakeClient({ throws: true }); await decide(t, "abc", "approve"); runs.push(t);
  for (const c of runs) {
    const outs = c.calls.filter((x) => x[0] === "signOut");
    ok(outs.length >= 1, "signs out");
    for (const o of outs) eq(o[1], { scope: "local" });
  }
  const src = await Deno.readTextFile(new URL("./consent.js", import.meta.url));
  ok(!/signOut\(\s*\)/.test(src), "no bare signOut() left");
  ok(!/scope:\s*["']global["']/.test(src), "no global scope");
});
