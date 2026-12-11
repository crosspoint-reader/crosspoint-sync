/** CrossPoint Kindle Link popup. Thin shell over background.js messages. */

import { MARKETPLACES } from './lib.mjs';

const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);

function showError(msg) {
  const el = $('err');
  if (!msg) { el.hidden = true; return; }
  el.textContent = msg;
  el.hidden = false;
}

async function guard(btn, fn) {
  btn.disabled = true;
  showError(null);
  try {
    const r = await fn();
    if (!r?.ok) showError(r?.error ?? 'failed');
    return r;
  } catch (e) {
    showError(e?.message ?? String(e));
    return null;
  } finally {
    btn.disabled = false;
  }
}

let passwordMode = false;
let pollTimer = null;
let pollGen = 0; // bumped by stopPolling so an in-flight tick cannot reschedule itself
let confirmUrl = null;

function stopPolling() {
  pollGen++;
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
}

function showCode({ publicCode, interval, confirmUrl: url }) {
  confirmUrl = url;
  $('codeValue').textContent = publicCode;
  $('codeUrl').textContent = new URL(url).host + new URL(url).pathname;
  if (pollTimer) return;
  const gen = pollGen;
  const tick = async () => {
    const r = await send({ type: 'codepair-poll' }).catch((e) => ({ ok: false, error: e?.message }));
    if (gen !== pollGen) return; // cancelled while the request was in flight
    if (!r?.ok) { showError(r?.error ?? 'sign-in failed'); stopPolling(); await refresh(); return; }
    if (r.state === 'registered' || r.state === 'cancelled') { stopPolling(); await refresh(); return; }
    pollTimer = setTimeout(tick, Math.max(3, interval) * 1000);
  };
  pollTimer = setTimeout(tick, Math.max(3, interval) * 1000);
}

async function refresh() {
  const st = await send({ type: 'status' });
  const configured = !!st?.configured;
  const registered = !!st?.registered;
  $('connectSec').hidden = configured;
  $('registerSec').hidden = !configured || registered;
  $('statusSec').hidden = !configured || !registered;
  // A pending Amazon registration outlives the popup: show the waiting or code form again.
  const waiting = !!st?.codePending;
  $('codeWait').hidden = !waiting;
  $('codeForm').hidden = waiting || !!st?.otpPending || passwordMode;
  $('regForm').hidden = waiting || !!st?.otpPending || !passwordMode;
  $('otpForm').hidden = !st?.otpPending;
  if (waiting) showCode(st.codePending);
  else stopPolling();
  if (!configured) return;
  if (registered) {
    $('stDevice').textContent = st.deviceName ?? 'registered';
    $('stServer').textContent = `${st.username} @ ${st.server}`;
    $('stUpload').textContent = st.lastUpload ? new Date(st.lastUpload).toLocaleString() : 'not yet';
    if (st.lastError) showError(st.lastError);
  } else if (st.lastError) {
    // e.g. a rejected sign-in the background alarm hit while the popup was closed
    showError(st.lastError);
  }
}

$('connectBtn').addEventListener('click', (e) =>
  guard(e.target, async () => {
    const server = $('server').value.trim();
    const username = $('username').value.trim();
    const password = $('password').value;
    if (!server || !username || !password) return { ok: false, error: 'fill in server, username and password' };
    // Grant host access to the user's own server (runtime optional permission).
    const origin = new URL(server.includes('://') ? server : `https://${server}`).origin;
    const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
    if (!granted) return { ok: false, error: 'permission to reach your server was declined' };
    const r = await send({ type: 'connect', server, username, password });
    if (r?.ok) await refresh();
    return r;
  })
);

for (const [tld, label] of Object.entries(MARKETPLACES)) {
  const o = document.createElement('option');
  o.value = tld;
  o.textContent = label;
  $('marketplace').append(o);
}
$('marketplace').value = /^de\b/i.test(navigator.language) ? 'de' : 'com';

$('codeBtn').addEventListener('click', (e) =>
  guard(e.target, async () => {
    const r = await send({ type: 'codepair-begin', marketplace: $('marketplace').value, profile: $('profile').value });
    if (r?.ok) await refresh();
    return r;
  })
);

$('codeOpen').addEventListener('click', () => { if (confirmUrl) chrome.tabs.create({ url: confirmUrl }); });

$('codeCancel').addEventListener('click', (e) =>
  guard(e.target, async () => {
    stopPolling();
    const r = await send({ type: 'codepair-cancel' });
    await refresh();
    return r;
  })
);

$('showPassword').addEventListener('click', (e) => {
  e.preventDefault();
  passwordMode = true;
  refresh();
});

$('registerBtn').addEventListener('click', (e) =>
  guard(e.target, async () => {
    const email = $('email').value.trim();
    const password = $('amazonPassword').value;
    if (!email || !password) return { ok: false, error: 'enter your Amazon email and password' };
    const r = await send({ type: 'register-begin', email, password });
    if (r?.ok) await refresh(); // shows the code form (otp pending) or the linked status
    return r;
  })
);

$('otpBtn').addEventListener('click', (e) =>
  guard(e.target, async () => {
    const code = $('otp').value.trim();
    if (!code) return { ok: false, error: 'enter the code from Amazon’s email' };
    const r = await send({ type: 'register-complete', code });
    if (r?.ok) await refresh();
    return r;
  })
);

$('uploadBtn').addEventListener('click', (e) =>
  guard(e.target, async () => {
    const r = await send({ type: 'upload' });
    if (r?.ok) await refresh();
    return r;
  })
);

$('unlinkBtn').addEventListener('click', (e) =>
  guard(e.target, async () => {
    const r = await send({ type: 'unlink' });
    if (r?.ok) await refresh();
    return r;
  })
);

refresh();
