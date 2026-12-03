import {
  clientBucket,
  resolveClientIp,
  PrincipalThrottlerGuard,
} from './principal-throttler.guard';

describe('PrincipalThrottlerGuard', () => {
  const tracker = (request: Record<string, any>) =>
    (PrincipalThrottlerGuard.prototype as any).getTracker(request) as Promise<string>;

  afterEach(() => {
    delete process.env.TRUSTED_PROXY_CIDRS;
    delete process.env.TRUST_CF_CONNECTING_IP;
  });

  it('gives two authenticated users behind one proxy independent buckets', async () => {
    await expect(tracker({ user: { id: 'user-a' } })).resolves.toBe('user:user-a');
    await expect(tracker({ user: { id: 'user-b' } })).resolves.toBe('user:user-b');
  });

  it('keeps a PAT distinct from its JWT user bucket', async () => {
    await expect(tracker({ user: { id: 'user-a' }, pat: { id: 'pat-a' } })).resolves.toBe(
      'pat:pat-a',
    );
    await expect(tracker({ user: { id: 'user-a' } })).resolves.toBe('user:user-a');
  });

  it('uses CF-Connecting-IP through a trusted proxy only when TRUST_CF_CONNECTING_IP=true', async () => {
    process.env.TRUST_CF_CONNECTING_IP = 'true';
    await expect(
      tracker({
        socket: { remoteAddress: '172.18.0.2' },
        headers: { 'cf-connecting-ip': '198.51.100.23' },
      }),
    ).resolves.toBe('ip:198.51.100.23');
  });

  it('ignores spoofed forwarding headers from a non-proxy peer', () => {
    expect(
      resolveClientIp({
        socket: { remoteAddress: '198.51.100.7' },
        headers: {
          'cf-connecting-ip': '203.0.113.9',
          'x-forwarded-for': '203.0.113.10',
        },
        ip: '198.51.100.7',
      }),
    ).toBe('198.51.100.7');
  });

  it('takes the rightmost X-Forwarded-For hop that is not a trusted proxy', () => {
    expect(
      resolveClientIp({
        socket: { remoteAddress: '10.4.0.9' },
        headers: { 'x-forwarded-for': '198.51.100.24, 10.4.0.8' },
      }),
    ).toBe('198.51.100.24');
  });

  // PO157-R3-P2-1: Traefik appends, so a client-sent hop stays on the left.
  const viaTraefik = (headers: Record<string, unknown>) =>
    resolveClientIp({ socket: { remoteAddress: '172.18.0.2' }, headers });

  it('ignores a forged leftmost X-Forwarded-For hop', () => {
    expect(viaTraefik({ 'x-forwarded-for': '198.51.100.24' })).toBe('198.51.100.24');
    expect(viaTraefik({ 'x-forwarded-for': '203.0.113.66, 198.51.100.24' })).toBe('198.51.100.24');
    expect(viaTraefik({ 'x-forwarded-for': '203.0.113.67, 198.51.100.24' })).toBe('198.51.100.24');
  });

  it("keys a 'forged, real-client, traefik' chain on real-client", () => {
    expect(viaTraefik({ 'x-forwarded-for': '203.0.113.66, 198.51.100.24, 172.18.0.3' })).toBe(
      '198.51.100.24',
    );
  });

  it('joins repeated X-Forwarded-For headers before walking them', () => {
    expect(viaTraefik({ 'x-forwarded-for': ['203.0.113.66', '198.51.100.24, 10.0.0.5'] })).toBe(
      '198.51.100.24',
    );
  });

  it('ignores a forged CF-Connecting-IP while TRUST_CF_CONNECTING_IP is unset or false', () => {
    const headers = { 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '198.51.100.24' };
    expect(viaTraefik(headers)).toBe('198.51.100.24');
    process.env.TRUST_CF_CONNECTING_IP = 'false';
    expect(viaTraefik(headers)).toBe('198.51.100.24');
    expect(viaTraefik({ 'cf-connecting-ip': '203.0.113.9' })).toBe('172.18.0.2');
  });

  it('uses CF-Connecting-IP when TRUST_CF_CONNECTING_IP=true', () => {
    process.env.TRUST_CF_CONNECTING_IP = 'true';
    expect(
      viaTraefik({ 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '198.51.100.24' }),
    ).toBe('203.0.113.9');
  });

  it('stops at an unparseable hop and keys on the nearest trusted address', () => {
    expect(viaTraefik({ 'x-forwarded-for': '198.51.100.24, not-an-ip, 10.0.0.5' })).toBe(
      '10.0.0.5',
    );
    expect(viaTraefik({ 'x-forwarded-for': '' })).toBe('172.18.0.2');
  });

  // PO-157-P3s: a hop written as ip:port (or [ipv6]:port) is still that
  // address; main parsed neither, broke the walk, and bucketed every such
  // client on the proxy.
  it('parses an X-Forwarded-For hop written with a trailing port', () => {
    expect(viaTraefik({ 'x-forwarded-for': '198.51.100.9:4444' })).toBe('198.51.100.9');
    expect(viaTraefik({ 'x-forwarded-for': '[2001:db8::1]:443' })).toBe('2001:db8::1');
    expect(viaTraefik({ 'x-forwarded-for': '203.0.113.66, 198.51.100.9:4444, 10.0.0.5' })).toBe(
      '198.51.100.9',
    );
  });

  it('accepts a mapped IPv4 in a hop but treats ::ffff:not-an-ip as unparseable', () => {
    expect(viaTraefik({ 'x-forwarded-for': '::ffff:198.51.100.9' })).toBe('198.51.100.9');
    expect(viaTraefik({ 'x-forwarded-for': '::ffff:not-an-ip' })).toBe('172.18.0.2');
    expect(viaTraefik({ 'x-forwarded-for': '::ffff:not-an-ip, 10.0.0.5' })).toBe('10.0.0.5');
  });

  // PO-157-P3s: one IPv6 subscriber rotates inside its /64, so the bucket is
  // the /64, not the address. IPv4 and non-IPs are unchanged.
  it('buckets an IPv6 client on its /64 and an IPv4 client on its address', async () => {
    expect(clientBucket('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(clientBucket('2001:db8::ffff')).toBe('2001:db8:0:0::/64');
    expect(clientBucket('2001:db8:0:1::1')).toBe('2001:db8:0:1::/64');
    expect(clientBucket('2001:0db8:0000:0001:0000:0000:0000:0009')).toBe('2001:db8:0:1::/64');
    expect(clientBucket('203.0.113.7')).toBe('203.0.113.7');
    expect(clientBucket('unknown')).toBe('unknown');
    await expect(tracker(viaTraefikReq({ 'x-forwarded-for': '2001:db8::abcd' }))).resolves.toBe(
      'ip:2001:db8:0:0::/64',
    );
    await expect(tracker(viaTraefikReq({ 'x-forwarded-for': '203.0.113.7' }))).resolves.toBe(
      'ip:203.0.113.7',
    );
  });
});

function viaTraefikReq(headers: Record<string, unknown>): Record<string, any> {
  return { socket: { remoteAddress: '172.18.0.2' }, headers };
}
