/**
 * Shared, dependency-free helpers for the CrossPoint Kindle Link extension.
 * Runs in a Manifest V3 service worker (no DOM guaranteed) and in Node for tests.
 *
 * The extension is AUTH-ONLY: it registers the device credential (unsigned
 * calls) and uploads it. All signed Whispersync traffic (library of purchased
 * books, reading positions) is the SERVER's job — it holds the credential and
 * speaks Fiona/CDE itself. Sideloaded (Send-to-Kindle) docs are matched by
 * pasting their ASIN on the dashboard's match page. See docs/design/kindle-sync.md.
 */

export function escapeXml(v) {
  return String(v)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function registrationBody({ email, password, serial, deviceName, deviceType, softwareVersion }) {
  return (
    `<request><parameters>` +
    `<deviceType>${deviceType}</deviceType>` +
    `<deviceSerialNumber>${escapeXml(serial)}</deviceSerialNumber>` +
    `<email>${escapeXml(email)}</email>` +
    `<password>${escapeXml(password)}</password>` +
    `<deviceName>${escapeXml(deviceName)}</deviceName>` +
    `<pid>510FD7ED</pid>` +
    `<softwareVersion>${softwareVersion}</softwareVersion>` +
    `<os_version>5.0</os_version>` +
    `<device_model>Android Phone</device_model>` +
    `</parameters><softwareVersions>` +
    `<softwareVersion name="oem_vendor" value="Kindle"/>` +
    `<softwareVersion name="oem_platform" value="Redding"/>` +
    `<softwareVersion name="oem_version" value="kindle-android-20"/>` +
    `</softwareVersions></request>`
  );
}

/** One tag's text from flat Amazon XML (CDATA-tolerant). */
export function xmlField(xml, tag) {
  const m = new RegExp(`<${tag}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${tag}>`).exec(xml);
  return m?.[1]?.trim() ?? '';
}

export function parseRegisterResponseXml(xml) {
  const adpToken = xmlField(xml, 'adp_token');
  const privateKey = xmlField(xml, 'device_private_key');
  if (!adpToken || !privateKey) {
    const message = xmlField(xml, 'message') || xmlField(xml, 'error');
    throw new Error(message || 'Amazon did not return device credentials');
  }
  return { adpToken, privateKey, deviceName: xmlField(xml, 'user_device_name') };
}


// --- Device-code sign-in (works with SMS / authenticator 2-step, any marketplace) -------
//
// The user confirms a short code on Amazon's own page (amazon.<tld>/code), where Amazon
// handles the password, the second factor and captchas; this extension never sees any of
// them. Then `auth/register` hands out the device credential. Request shapes follow the
// public Audible client (mkb79/Audible, 2026), see docs/design/kindle-whispersync-bidirectional.md.
// UNVERIFIED here: whether this credential is accepted by the Whispersync hosts.

/** Amazon marketplaces by top-level domain, as the auth hosts name them. */
export const MARKETPLACES = {
  de: 'Germany (amazon.de)',
  com: 'United States (amazon.com)',
  'co.uk': 'United Kingdom (amazon.co.uk)',
  fr: 'France (amazon.fr)',
  it: 'Italy (amazon.it)',
  es: 'Spain (amazon.es)',
  ca: 'Canada (amazon.ca)',
  'com.au': 'Australia (amazon.com.au)',
  'co.jp': 'Japan (amazon.co.jp)',
  in: 'India (amazon.in)',
  'com.br': 'Brazil (amazon.com.br)',
};

export function assertMarketplace(tld) {
  if (!Object.hasOwn(MARKETPLACES, tld)) throw new Error(`unsupported Amazon marketplace: ${tld}`);
  return tld;
}

/** A serial of 40 random letters and digits (the format current Amazon registrations accept). */
export function randomSerial(randomBytes) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let out = '';
  for (const b of randomBytes) out += chars[b % chars.length];
  return out;
}

const AUTH_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

function authHeaders(tld) {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': AUTH_UA,
    'x-amzn-identity-auth-domain': `api.amazon.${tld}`,
  };
}

export function codePairUrl(tld) { return `https://api.amazon.${assertMarketplace(tld)}/auth/create/codepair`; }
export function codeRegisterUrl(tld) { return `https://api.amazon.${assertMarketplace(tld)}/auth/register`; }
/** Where the user confirms the code. */
export function codeConfirmUrl(tld) { return `https://www.amazon.${assertMarketplace(tld)}/code`; }

/**
 * The app identity a device-code registration claims. `kindle-ios` follows mkb79/kindle (Kindle for iOS,
 * 2021: the only public Kindle-reader profile for `auth/register` found); its app version is old and
 * Amazon may refuse it. `audible-ios` is the profile that has been used and works for reads and
 * `syncMetaData`; `last_read` writes were not stored with it (see the design doc).
 */
export const PROFILES = {
  'kindle-ios': {
    label: 'Kindle for iOS', deviceName: 'CrossPoint Sync (Kindle)',
    deviceType: 'AGZZ1ST63LKBW', appName: 'Kindle for iOS', appVersion: '6.38.0.100',
    osVersion: '14.4', softwareVersion: '1184366692', model: 'iPhone',
  },
  'audible-ios': {
    label: 'Audible for iPhone', deviceName: 'CrossPoint Sync',
    deviceType: 'A2CZJZGLK2JJVM', appName: 'Audible', appVersion: '4.60',
    osVersion: '26.2', softwareVersion: '46000856', model: 'iPhone',
  },
};
export const DEFAULT_PROFILE = 'kindle-ios';
export function assertProfile(name) {
  if (!Object.hasOwn(PROFILES, name)) throw new Error(`unknown device profile: ${name}`);
  return PROFILES[name];
}

export function codePairRequest({ tld, serial, deviceType, profile }) {
  if (profile) deviceType = assertProfile(profile).deviceType;
  return {
    url: codePairUrl(tld),
    init: {
      method: 'POST',
      headers: authHeaders(tld),
      body: JSON.stringify({
        code_data: { device_serial: serial, device_type: deviceType, domain: 'Device' },
        code_properties: { code_duration: '600', code_length: '5' },
      }),
    },
  };
}

export function parseCodePair(json) {
  const publicCode = json?.public_code, privateCode = json?.private_code;
  if (typeof publicCode !== 'string' || typeof privateCode !== 'string' || !publicCode || !privateCode) {
    throw new Error('Amazon did not return a sign-in code');
  }
  return {
    publicCode,
    privateCode,
    expiresIn: Number(json.expires_in) > 0 ? Number(json.expires_in) : 600,
    interval: Number(json.polling_interval_in_seconds) > 0 ? Number(json.polling_interval_in_seconds) : 5,
  };
}

export function codeRegisterRequest({ tld, serial, deviceType, publicCode, privateCode, deviceName, profile }) {
  const p = profile
    ? assertProfile(profile)
    : { deviceType, appName: 'Audible', appVersion: '4.60', osVersion: '26.2', softwareVersion: '46000856', model: 'iPhone' };
  return {
    url: codeRegisterUrl(tld),
    init: {
      method: 'POST',
      headers: authHeaders(tld),
      body: JSON.stringify({
        auth_data: { code_pair: { public_code: publicCode, private_code: privateCode }, use_global_authentication: 'true' },
        requested_token_type: ['bearer', 'mac_dms', 'website_cookies'],
        cookies: { website_cookies: [], domain: `.amazon.${tld}` },
        registration_data: {
          domain: 'Device',
          app_name: p.appName,
          app_version: p.appVersion,
          device_model: p.model,
          device_name: deviceName ?? p.deviceName,
          device_serial: serial,
          device_type: p.deviceType,
          os_version: p.osVersion,
          software_version: p.softwareVersion,
        },
        requested_extensions: ['device_info', 'customer_info'],
      }),
    },
  };
}

/**
 * One poll's answer: `{ state: 'pending' }` until the user has confirmed the code (Amazon
 * answers 401 then), `{ state: 'retry' }` for 429 and 5xx, else the credential or an error.
 * Only the device credential is kept; bearer tokens and cookies in the answer are dropped.
 */
export function parseCodeRegister(status, json) {
  if (status === 401) return { state: 'pending' };
  if (status === 429 || status >= 500) return { state: 'retry' };
  const tokens = json?.response?.success?.tokens;
  const dms = tokens?.mac_dms;
  if (status >= 200 && status < 300 && dms?.adp_token && dms?.device_private_key) {
    return {
      state: 'registered',
      device: {
        adpToken: String(dms.adp_token),
        privateKey: String(dms.device_private_key),
        deviceName: String(json.response.success.extensions?.device_info?.device_name ?? ''),
      },
    };
  }
  const message = json?.response?.error?.message ?? json?.error_description ?? json?.message;
  throw new Error(message ? `Amazon: ${message}` : `Amazon registration failed (HTTP ${status})`);
}
