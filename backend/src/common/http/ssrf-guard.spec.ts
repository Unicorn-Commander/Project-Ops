import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import {
  allowLoopbackTargetsEnabled,
  HostLookup,
  SsrfBlockedError,
  isNonPublicAddress,
  pinnedAgents,
  pinnedLookup,
  vetHost,
  vetUrl,
} from './ssrf-guard';

const PUBLIC_V4 = '93.184.216.34';
const PUBLIC_V6 = '2606:2800:220:1:248:1893:25c8:1946';

/** A fake resolver: no test here touches real DNS. */
const resolving =
  (...addresses: string[]): HostLookup =>
  async () =>
    addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));

async function refusal(p: Promise<unknown>): Promise<string> {
  const err = await p.then(
    () => null,
    (e) => e,
  );
  expect(err).toBeInstanceOf(SsrfBlockedError);
  return (err as SsrfBlockedError).reason;
}

describe('isNonPublicAddress (PO-SSRF-1 classifier)', () => {
  it.each([
    '127.0.0.1',
    '127.255.255.254',
    '0.0.0.0',
    '10.0.0.1',
    '10.255.255.255',
    '172.16.0.1',
    '172.17.0.1', // docker bridge
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254', // cloud metadata
    '100.64.0.1', // CGNAT
    '100.127.255.255',
    '192.0.0.1',
    '192.0.0.255',
    '192.0.2.1',
    '198.18.0.1', // benchmarking
    '198.19.255.255',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1', // multicast
    '239.255.255.255',
    '240.0.0.1', // reserved
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1', // v4-mapped, dotted
    '::ffff:7f00:1', // v4-mapped, hex
    '::ffff:a9fe:a9fe', // v4-mapped 169.254.169.254, hex
    '0:0:0:0:0:ffff:0a00:0001', // v4-mapped 10.0.0.1, long form
    '::ffff:0:a9fe:a9fe', // SIIT/IPv4-translatable 169.254.169.254 (PO-156-G1)
    '::ffff:0:0:0', // SIIT/IPv4-translatable base (PO-156-G1)
    '::7f00:1', // deprecated v4-compatible
    '64:ff9b::7f00:1', // NAT64 of 127.0.0.1
    '64:ff9b::a9fe:a9fe', // NAT64 of 169.254.169.254
    '64:ff9b:1::1',
    '2002:7f00:1::1', // 6to4 of 127.0.0.1
    '2002:a9fe:a9fe::1', // 6to4 of 169.254.169.254
    '2001::1', // Teredo
    '2001:db8::1',
    'fc00::1',
    'fd12:3456:789a::1', // ULA
    'fe80::1', // link-local
    'fe80::1%eth0',
    'fec0::1',
    'ff02::1', // multicast
    '[::1]',
    'not-an-ip',
    '',
  ])('%s is non-public', (address) => {
    expect(isNonPublicAddress(address)).toBe(true);
  });

  it.each([
    PUBLIC_V4,
    '8.8.8.8',
    '1.1.1.1',
    '172.32.0.1',
    '100.128.0.1',
    '198.20.0.1',
    '223.255.255.254',
    '::ffff:8.8.8.8',
    '::ffff:808:808',
    PUBLIC_V6,
    '2a00:1450:4001:81b::200e',
  ])('%s is public', (address) => {
    expect(isNonPublicAddress(address)).toBe(false);
  });
});

describe('vetUrl (PO-SSRF-1: host from new URL, every answer checked)', () => {
  const publicDns = resolving(PUBLIC_V4);

  it.each([
    'https://127.0.0.1/hook',
    'https://10.1.2.3/hook',
    'https://169.254.169.254/latest/meta-data/',
    'https://192.168.0.10:8443/hook',
    'https://172.17.0.1/hook',
    'https://100.64.0.1/hook',
    'https://198.18.0.1/hook',
    'https://192.0.0.1/hook',
    'https://224.0.0.1/hook',
    'https://240.0.0.1/hook',
    'https://0.0.0.0/hook',
    // Spellings new URL() canonicalizes to 127.0.0.1 / 169.254.169.254.
    'https://2130706433/hook',
    'https://0x7f.0.0.1/hook',
    'https://0177.0.0.1/hook',
    'https://127.1/hook',
    'https://0xa9fea9fe/hook',
    // The hand-parse bypass from PR #155: the host is 169.254.169.254.
    'https://169.254.169.254#@example.com/',
    'https://169.254.169.254?@example.com/',
    'https://169.254.169.254\\@example.com/',
    'https://example.com@169.254.169.254/',
    'https://[::1]/hook',
    'https://[::ffff:127.0.0.1]/hook',
    'https://[::ffff:7f00:1]/hook',
    'https://[::ffff:a9fe:a9fe]/hook',
    'https://[::ffff:0:a9fe:a9fe]/hook', // SIIT spelling of 169.254.169.254 (PO-156-G1)
    'https://[64:ff9b::7f00:1]/hook',
    'https://[2002:7f00:1::1]/hook',
    'https://[fd00::1]/hook',
    'https://[fe80::1]/hook',
    'https://[ff02::1]/hook',
  ])('refuses %s', async (url) => {
    // The resolver would say "public": the literal must be refused on its own.
    expect(await refusal(vetUrl(url, { lookup: publicDns }))).toBe('blocked');
  });

  it('refuses a hostname that resolves to a private address', async () => {
    const lookup = resolving('10.0.0.5');
    expect(await refusal(vetUrl('https://internal.example.com/hook', { lookup }))).toBe('blocked');
  });

  it('refuses when ANY answer is private (public A, private AAAA and the reverse)', async () => {
    expect(
      await refusal(
        vetUrl('https://mixed.example.com/', { lookup: resolving(PUBLIC_V4, 'fd00::1') }),
      ),
    ).toBe('blocked');
    expect(
      await refusal(
        vetUrl('https://mixed.example.com/', { lookup: resolving('192.168.1.1', PUBLIC_V6) }),
      ),
    ).toBe('blocked');
    expect(
      await refusal(
        vetUrl('https://mixed.example.com/', { lookup: resolving(PUBLIC_V4, '127.0.0.1') }),
      ),
    ).toBe('blocked');
  });

  it('refuses localhost (resolves to loopback) unless allowLoopback is set', async () => {
    const lookup = resolving('127.0.0.1', '::1');
    expect(await refusal(vetUrl('https://localhost:4000/hook', { lookup }))).toBe('blocked');
    expect(await refusal(vetUrl('http://localhost:4000/hook', { lookup }))).toBe('blocked');
    const ok = await vetUrl('http://localhost:4000/hook', { lookup, allowLoopback: true });
    expect(ok.loopback).toBe(true);
  });

  it('allowLoopback never opens a private range', async () => {
    const opts = { lookup: publicDns, allowLoopback: true };
    expect(await refusal(vetUrl('https://10.0.0.1/', opts))).toBe('blocked');
    expect(await refusal(vetUrl('https://169.254.169.254/', opts))).toBe('blocked');
    expect(
      await refusal(
        vetUrl('https://x.example.com/', {
          lookup: resolving('127.0.0.1', '10.0.0.1'),
          allowLoopback: true,
        }),
      ),
    ).toBe('blocked');
  });

  it('refuses a name that does not resolve, and an empty answer', async () => {
    const failing: HostLookup = async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    };
    expect(await refusal(vetUrl('https://nx.example.com/', { lookup: failing }))).toBe('dns');
    expect(await refusal(vetUrl('https://nx.example.com/', { lookup: resolving() }))).toBe('dns');
  });

  it('refuses plain http to a public host, other schemes, and garbage', async () => {
    expect(await refusal(vetUrl('http://hooks.example.com/in', { lookup: publicDns }))).toBe(
      'scheme',
    );
    expect(await refusal(vetUrl('ftp://hooks.example.com/in', { lookup: publicDns }))).toBe(
      'scheme',
    );
    expect(await refusal(vetUrl('file:///etc/passwd', { lookup: publicDns }))).toBe('scheme');
    expect(await refusal(vetUrl('not a url', { lookup: publicDns }))).toBe('invalid_url');
  });

  it('accepts an https url on a public host and returns the address to pin', async () => {
    const lookup = jest.fn(resolving(PUBLIC_V4, PUBLIC_V6));
    const vetted = await vetUrl('https://hooks.example.com/in', { lookup });
    expect(vetted.hostname).toBe('hooks.example.com');
    expect(vetted.address).toEqual({ address: PUBLIC_V4, family: 4 });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith('hooks.example.com');
  });

  it('vetHost accepts a public literal without a lookup', async () => {
    const lookup = jest.fn(resolving('10.0.0.1'));
    await expect(vetHost('8.8.8.8', { lookup })).resolves.toEqual([
      { address: '8.8.8.8', family: 4 },
    ]);
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('pinnedLookup / pinnedAgents (the request goes to the vetted address)', () => {
  it('answers every name with the vetted address, in both callback shapes', () => {
    const lookup = pinnedLookup({ address: PUBLIC_V4, family: 4 });
    const single = jest.fn();
    lookup('rebind.example.com', {}, single);
    expect(single).toHaveBeenCalledWith(null, PUBLIC_V4, 4);
    const all = jest.fn();
    lookup('rebind.example.com', { all: true }, all);
    expect(all).toHaveBeenCalledWith(null, [{ address: PUBLIC_V4, family: 4 }]);
  });

  it('a request for a hostname connects to the pinned address, not to DNS', async () => {
    // A loopback listener stands in for "the vetted address"; the hostname in
    // the request does not resolve anywhere, so only the pin can reach it.
    const server = http.createServer((req, res) => {
      res.end(`host=${req.headers.host}`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const { httpAgent } = pinnedAgents({ address: '127.0.0.1', family: 4 });
      const body = await new Promise<string>((resolve, reject) => {
        const req = http.request(
          { host: 'pinned.invalid', port, path: '/', method: 'POST', agent: httpAgent },
          (res) => {
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () => resolve(data));
          },
        );
        req.on('error', reject);
        req.end();
      });
      // The Host header still carries the name: only the socket is pinned.
      expect(body).toBe(`host=pinned.invalid:${port}`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('allowLoopbackTargetsEnabled (PO-SSRF-1 gate)', () => {
  const LOOPBACK = resolving('127.0.0.1');

  it('is off unless PO_ALLOW_LOOPBACK_TARGETS is exactly 1', () => {
    expect(allowLoopbackTargetsEnabled({})).toBe(false);
    expect(allowLoopbackTargetsEnabled({ NODE_ENV: 'test' })).toBe(false);
    expect(allowLoopbackTargetsEnabled({ PO_ALLOW_LOOPBACK_TARGETS: '' })).toBe(false);
    expect(allowLoopbackTargetsEnabled({ PO_ALLOW_LOOPBACK_TARGETS: 'true' })).toBe(false);
    expect(allowLoopbackTargetsEnabled({ PO_ALLOW_LOOPBACK_TARGETS: '0' })).toBe(false);
    expect(allowLoopbackTargetsEnabled({ PO_ALLOW_LOOPBACK_TARGETS: '1' })).toBe(true);
  });

  it('NODE_ENV=test alone keeps a loopback target refused; the flag opens it', async () => {
    // The production-container-with-NODE_ENV=test case: shut without the flag.
    const realEnv = process.env.NODE_ENV;
    const realFlag = process.env.PO_ALLOW_LOOPBACK_TARGETS;
    process.env.NODE_ENV = 'test';
    delete process.env.PO_ALLOW_LOOPBACK_TARGETS;
    try {
      expect(await refusal(vetHost('loop.example.com', { lookup: LOOPBACK }))).toBe('blocked');
      process.env.PO_ALLOW_LOOPBACK_TARGETS = '1';
      const answers = await vetHost('loop.example.com', {
        lookup: LOOPBACK,
        allowLoopback: allowLoopbackTargetsEnabled(),
      });
      expect(answers[0].address).toBe('127.0.0.1');
    } finally {
      process.env.NODE_ENV = realEnv;
      if (realFlag === undefined) delete process.env.PO_ALLOW_LOOPBACK_TARGETS;
      else process.env.PO_ALLOW_LOOPBACK_TARGETS = realFlag;
    }
  });
});
