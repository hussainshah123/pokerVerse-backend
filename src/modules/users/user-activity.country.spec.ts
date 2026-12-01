import { clientIp, clientSource, countryOfIp, UserActivityService } from './user-activity.service.js';

describe('country detection', () => {
  it('reads the client IP from proxy headers (first hop)', () => {
    expect(clientIp({ 'x-forwarded-for': '39.32.0.1, 10.0.0.2' })).toBe('39.32.0.1');
    expect(clientIp({ 'x-real-ip': '8.8.8.8' })).toBe('8.8.8.8');
    expect(clientIp({ 'x-forwarded-for': 'not-an-ip' })).toBeNull();
    expect(clientIp({})).toBeNull();
  });

  it('maps public IPs to ISO countries offline; private ones to null', () => {
    expect(countryOfIp('39.32.0.1')).toBe('PK');
    expect(countryOfIp('8.8.8.8')).toBe('US');
    expect(countryOfIp('10.1.2.3')).toBeNull();
    expect(countryOfIp(null)).toBeNull();
  });

  it('builds the client source with IP country and device region', () => {
    const s = clientSource({ 'x-platform': 'android', 'x-forwarded-for': '39.32.0.1', 'x-device-region': 'ae' });
    expect(s).toMatchObject({ platform: 'ANDROID', ipCountry: 'PK', deviceRegion: 'AE' });
    expect(clientSource({ 'x-device-region': 'pakistan' }).deviceRegion).toBeNull();
  });

  it('records signup country, last country, source and travel history', () => {
    const a = new UserActivityService();
    a.recordSignup('u1', 'GUEST', { platform: 'ANDROID', appVersion: '1.0.0', ipCountry: 'PK', deviceRegion: 'PK' });
    a.recordLogin('u1', 'REFRESH', { platform: 'ANDROID', appVersion: '1.0.0', ipCountry: 'AE', deviceRegion: 'PK' });
    a.recordLogin('u1', 'REFRESH', { platform: 'ANDROID', appVersion: '1.0.0', ipCountry: null, deviceRegion: 'GB' });
    const v = a.view({ id: 'u1', isGuest: true });
    expect(v).toMatchObject({ signupCountry: 'PK', lastCountry: 'GB', countrySource: 'DEVICE', countriesSeen: ['PK', 'AE', 'GB'] });
    expect(a.countryOf('u1')).toBe('GB');
    expect(a.view({ id: 'nobody', isGuest: false })).toMatchObject({ signupCountry: null, lastCountry: null, countriesSeen: [] });
  });
});
