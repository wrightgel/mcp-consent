// Copy to config.js (untracked) and fill in. Publishable key only; never a secret key.
// allowedOrigins: at most one extra https origin (scheme and host only, no path) the page may return to besides
// https://claude.ai; the hlxsystem deploy writes the origin of the callback Grok Bot shows. More than one, or anything
// that is not exactly one https origin, adds nothing.
window.HLX_CONFIG = {
  url: "https://<project-ref>.supabase.co",
  publishableKey: "<publishable-key>",
  allowedOrigins: ["https://<callback-host>"],
};
