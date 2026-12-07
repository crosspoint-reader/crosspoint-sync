import { describe, expect, it } from 'vitest';
import {
  codeConfirmUrl,
  codePairRequest,
  codeRegisterRequest,
  parseCodePair,
  parseCodeRegister,
  parseRegisterResponseXml,
  randomSerial,
  registrationBody,
  xmlField,
} from '../extension/lib.mjs';

describe('registration + XML parsing', () => {
  it('builds the registration body with escaped fields', () => {
    const body = registrationBody({
      email: 'a&b@example.com',
      password: 'x<y',
      serial: 's'.repeat(40),
      deviceName: 'CrossPoint Sync',
      deviceType: 'A3VNNDO1I14V03',
      softwareVersion: '1124597795',
    });
    expect(body).toContain('<email>a&amp;b@example.com</email>');
    expect(body).toContain('<password>x&lt;y</password>');
    expect(body).toContain(`<deviceSerialNumber>${'s'.repeat(40)}</deviceSerialNumber>`);
  });

  it('parses the register response, CDATA-tolerant', () => {
    const xml =
      '<response><adp_token><![CDATA[tok123]]></adp_token><device_private_key>a2V5</device_private_key>' +
      '<user_device_name>CrossPoint Sync</user_device_name></response>';
    expect(parseRegisterResponseXml(xml)).toEqual({
      adpToken: 'tok123',
      privateKey: 'a2V5',
      deviceName: 'CrossPoint Sync',
    });
  });

  it('throws Amazon’s message when no credential is returned', () => {
    expect(() => parseRegisterResponseXml('<response><message>bad code</message></response>')).toThrow('bad code');
  });

  it('xmlField extracts plain and empty values', () => {
    expect(xmlField('<a><b> x </b></a>', 'b')).toBe('x');
    expect(xmlField('<a/>', 'b')).toBe('');
  });
});

describe('device-code sign-in', () => {
  it('builds the code request for the chosen marketplace and refuses unknown ones', () => {
    const r = codePairRequest({ tld: 'de', serial: 'S'.repeat(40), deviceType: 'A2CZJZGLK2JJVM' });
    expect(r.url).toBe('https://api.amazon.de/auth/create/codepair');
    expect(r.init.headers['x-amzn-identity-auth-domain']).toBe('api.amazon.de');
    expect(JSON.parse(r.init.body)).toEqual({
      code_data: { device_serial: 'S'.repeat(40), device_type: 'A2CZJZGLK2JJVM', domain: 'Device' },
      code_properties: { code_duration: '600', code_length: '5' },
    });
    expect(codeConfirmUrl('de')).toBe('https://www.amazon.de/code');
    expect(() => codePairRequest({ tld: 'evil.test/x', serial: 'S', deviceType: 'T' })).toThrow('unsupported');
    expect(() => codeConfirmUrl('de@evil.test')).toThrow('unsupported');
  });

  it('makes serials of letters and digits', () => {
    const serial = randomSerial(new Uint8Array(40).map((_, i) => i * 7));
    expect(serial).toMatch(/^[A-Z0-9]{40}$/);
  });

  it('parses the code answer, with defaults for the timings', () => {
    expect(parseCodePair({ public_code: 'AB12C', private_code: 'priv', expires_in: 600, polling_interval_in_seconds: 3 }))
      .toEqual({ publicCode: 'AB12C', privateCode: 'priv', expiresIn: 600, interval: 3 });
    expect(parseCodePair({ public_code: 'AB12C', private_code: 'priv' })).toMatchObject({ expiresIn: 600, interval: 5 });
    expect(() => parseCodePair({})).toThrow('sign-in code');
  });

  it('builds the registration poll with the codes, the domain and the device', () => {
    const r = codeRegisterRequest({ tld: 'de', serial: 'S', deviceType: 'T', publicCode: 'AB12C', privateCode: 'priv', deviceName: 'CrossPoint Sync' });
    const body = JSON.parse(r.init.body);
    expect(r.url).toBe('https://api.amazon.de/auth/register');
    expect(body.auth_data.code_pair).toEqual({ public_code: 'AB12C', private_code: 'priv' });
    expect(body.cookies.domain).toBe('.amazon.de');
    expect(body.requested_token_type).toContain('mac_dms');
    expect(body.registration_data).toMatchObject({ device_serial: 'S', device_type: 'T', device_name: 'CrossPoint Sync', domain: 'Device' });
  });

  it('tells pending, retry, registered and failed apart, and keeps only the device credential', () => {
    expect(parseCodeRegister(401, {})).toEqual({ state: 'pending' });
    expect(parseCodeRegister(429, {})).toEqual({ state: 'retry' });
    expect(parseCodeRegister(503, {})).toEqual({ state: 'retry' });
    const ok = parseCodeRegister(200, { response: { success: {
      tokens: { mac_dms: { adp_token: 'tok', device_private_key: 'a2V5' }, bearer: { access_token: 'SECRET' }, website_cookies: [{ Name: 'x' }] },
      extensions: { device_info: { device_name: 'My iPhone' } },
    } } });
    expect(ok).toEqual({ state: 'registered', device: { adpToken: 'tok', privateKey: 'a2V5', deviceName: 'My iPhone' } });
    expect(JSON.stringify(ok)).not.toContain('SECRET');
    expect(() => parseCodeRegister(400, { response: { error: { message: 'bad request' } } })).toThrow('Amazon: bad request');
    expect(() => parseCodeRegister(200, { response: { success: { tokens: {} } } })).toThrow('HTTP 200');
  });
});
