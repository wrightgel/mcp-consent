# Consent page

A static page where a person signs in and approves or denies an OAuth authorization request.

- Opened with `?authorization_id=<id>`; any other value is refused.
- Not signed in: asks for an email address and sends a sign-in link. Sign-ups are off, and the answer is the same whether or not the address is known.
- Signed in: shows the application name, the address it returns to and the access it asks for. Approve and Deny are always shown, even for an application that was approved before; then the name and access list are not available, so a fixed label shows, Approve returns to `https://claude.ai` and Deny follows nothing.
- One call at a time: the buttons are disabled while a call runs, and stay disabled after Approve or Deny.
- After Approve or Deny it signs out and returns to `https://claude.ai` only; any other return address is refused.
- Refuses to run inside a frame. Everything from outside is shown as plain text.

## Files
- `index.html`, `consent.js`: the page.
- `config.example.js`: the shape of the page's settings. The deploy writes `config.js` at publish; it is never created or committed in this folder.
- `consent_test.js`: `deno test --no-remote consent_test.js`; `python3 test_consent.py` runs it.

The page loads supabase-js 2.119.0 from jsdelivr with a pinned integrity hash. To change the version, update the `src` and `integrity` together.
