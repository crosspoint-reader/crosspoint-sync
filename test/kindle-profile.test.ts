import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JS module shared with the extension
import { DEFAULT_PROFILE, PROFILES, assertProfile, codePairRequest, codeRegisterRequest } from '../extension/lib.mjs';

describe('device profiles of the device-code sign-in', () => {
  it('defaults to the Kindle for iOS profile and claims it consistently in both requests', () => {
    expect(DEFAULT_PROFILE).toBe('kindle-ios');
    const pair = JSON.parse(codePairRequest({ tld: 'de', serial: 'S', profile: DEFAULT_PROFILE }).init.body);
    expect(pair.code_data.device_type).toBe('AGZZ1ST63LKBW');
    const reg = JSON.parse(codeRegisterRequest({
      tld: 'de', serial: 'S', publicCode: 'AB12C', privateCode: 'p', profile: DEFAULT_PROFILE,
    }).init.body);
    expect(reg.registration_data).toMatchObject({
      device_type: 'AGZZ1ST63LKBW', app_name: 'Kindle for iOS', device_serial: 'S',
    });
    expect(reg.registration_data.device_name).toBe('CrossPoint Sync (Kindle)');
    expect(reg.requested_token_type).toEqual(['bearer', 'mac_dms', 'website_cookies']);
  });

  it('keeps the Audible profile selectable and the old call shape working', () => {
    const reg = JSON.parse(codeRegisterRequest({
      tld: 'de', serial: 'S', publicCode: 'a', privateCode: 'b', deviceName: 'n', profile: 'audible-ios',
    }).init.body);
    expect(reg.registration_data).toMatchObject({ device_type: PROFILES['audible-ios'].deviceType, app_name: 'Audible' });
    const old = JSON.parse(codeRegisterRequest({ tld: 'de', serial: 'S', deviceType: 'T', publicCode: 'a', privateCode: 'b', deviceName: 'n' }).init.body);
    expect(old.registration_data).toMatchObject({ device_type: 'T', app_name: 'Audible' });
  });

  it('refuses an unknown profile', () => {
    expect(() => assertProfile('toString')).toThrow('unknown device profile');
    expect(() => codePairRequest({ tld: 'de', serial: 'S', profile: 'nope' })).toThrow('unknown device profile');
  });
});
