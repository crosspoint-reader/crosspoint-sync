/** CrossPoint Kindle Link popup. Thin shell over background.js messages. */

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

async function refresh() {
  const st = await send({ type: 'status' });
  const configured = !!st?.configured;
  const registered = !!st?.registered;
  $('connectSec').hidden = configured;
  $('registerSec').hidden = !configured || registered;
  $('statusSec').hidden = !configured || !registered;
  // A pending Amazon sign-in outlives the popup: show it again.
  $('codeWait').hidden = !st?.code;
  $('codeForm').hidden = !!st?.code || !!st?.otpPending || passwordMode;
  $('regForm').hidden = !!st?.code || !!st?.otpPending || !passwordMode;
  $('otpForm').hidden = !st?.otpPending;
  if (st?.code) {
    $('codeValue').textContent = st.code.value;
    $('codeOpen').href = `https://www.amazon.${st.code.tld}/code?cbl-code=${st.code.value}`;
  }
  if (!configured) return;
  if (registered) {
    $('stDevice').textContent = st.deviceName ?? 'registered';
    $('stServer').textContent = `${st.username} @ ${st.server}`;
    $('stUpload').textContent = st.lastUpload ? new Date(st.lastUpload).toLocaleString() : 'not yet';
    if (st.lastError) showError(st.lastError);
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

$('codeBtn').addEventListener('click', (e) =>
  guard(e.target, async () => {
    const r = await send({ type: 'code-begin', tld: $('tld').value });
    if (r?.ok) {
      await refresh();
      $('codeOpen').click();
    }
    return r;
  })
);

$('codeCheck').addEventListener('click', (e) =>
  guard(e.target, async () => {
    const r = await send({ type: 'code-check' });
    await refresh();
    return r;
  })
);

for (const btn of document.querySelectorAll('.cancel')) {
  btn.addEventListener('click', () =>
    guard(btn, async () => {
      const r = await send({ type: 'cancel' });
      await refresh();
      return r;
    })
  );
}

for (const link of document.querySelectorAll('.switch')) {
  link.addEventListener('click', () => {
    passwordMode = !passwordMode;
    showError(null);
    refresh();
  });
}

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
    await refresh(); // a wrong code ends the attempt: show the password form again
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

await refresh();
if (!$('codeWait').hidden) $('codeCheck').click();
