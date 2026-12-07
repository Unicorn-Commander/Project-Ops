import { redactError, redactRequestUrl, redactText } from './redact-error';

describe('redactText: URL userinfo', () => {
  it('strips user:password@ from a DSN', () => {
    expect(redactText('postgresql://u:REMOVED@db:5432/x refused')).toBe(
      'postgresql://[REDACTED]@db:5432/x refused',
    );
  });

  it('strips user-only userinfo too', () => {
    expect(redactText('connect postgres://admin@db:5432/app failed')).toBe(
      'connect postgres://[REDACTED]@db:5432/app failed',
    );
  });

  it('leaves a URL with no userinfo untouched', () => {
    expect(redactText('getaddrinfo ENOTFOUND uchub-keycloak:8080')).toBe(
      'getaddrinfo ENOTFOUND uchub-keycloak:8080',
    );
  });

  it('does not mangle a bare email (no scheme://)', () => {
    expect(redactText('owner alice@example.com unreachable')).toBe(
      'owner alice@example.com unreachable',
    );
  });

  it('strips userinfo from every URL in the string', () => {
    const out = redactText('a postgres://a:REMOVED@h1/d b mysql://b:p2@h2/d');
    expect(out).not.toContain('p1');
    expect(out).not.toContain('p2');
  });

  // PO146-R2-1 (grok P1): userinfo runs through the LAST '@' of the authority,
  // so passwords containing the reserved characters are still stripped.
  it('strips userinfo when the password contains "@"', () => {
    expect(redactText('postgresql://user:REMOVED@ssword@db:5432/x refused')).toBe(
      'postgresql://[REDACTED]@db:5432/x refused',
    );
  });

  it('strips userinfo when the password contains "/"', () => {
    expect(redactText('postgresql://user:p/ssword@db:5432/x refused')).toBe(
      'postgresql://[REDACTED]@db:5432/x refused',
    );
  });

  it('strips userinfo when the password contains "#"', () => {
    expect(redactText('postgresql://user:REMOVED@db:5432/x refused')).toBe(
      'postgresql://[REDACTED]@db:5432/x refused',
    );
  });

  // PO146-R3-1: the userinfo region is bounded to the URL authority, so a
  // JSON-shaped log line keeps its other fields.
  it('bounds userinfo to the authority in JSON text (PO146-R3-1)', () => {
    const input = '{"url":"postgres://u:REMOVED@h/db","owner":"a@b.com","n":1}';
    const out = redactText(input);
    expect(out).toBe('{"url":"postgres://[REDACTED]@h/db","owner":"a@b.com","n":1}');
    const parsed = JSON.parse(out) as { url: string; owner: string; n: number };
    expect(parsed.url).toBe('postgres://[REDACTED]@h/db');
    expect(parsed.owner).toBe('a@b.com');
    expect(parsed.n).toBe(1);
  });

  // PO146-R4-3: raw whitespace or quotes inside a URL userinfo password are
  // out of scope (R3-1 trade-off). The userinfo region is bounded to the URL
  // authority ([^\s"'<>,}]*), so a password containing a raw space or quote is
  // not recognized as userinfo and is left as-is; percent-encoded passwords
  // (the form Prisma and libpq emit) are covered by the specs above.
});

describe('redactText: secret query params', () => {
  it.each(['token+suffix', 'token suffix', 'sig+suffix', 'sig suffix'])(
    'redacts a query name with a form-space separator: %s',
    (name) => {
      const input = `/api/v1/things?${name}=example-value&a=1`;
      expect(redactText(input)).toBe('/api/v1/things?a=1');
      expect(redactRequestUrl(input)).toBe('/api/v1/things?a=1');
    },
  );

  it.each(['X-Amz+Date', 'X-Amz Date'])(
    'redacts an X-Amz request parameter with a form-space separator: %s',
    (name) => {
      expect(redactRequestUrl(`/api/v1/things?${name}=example-value&a=1`)).toBe(
        '/api/v1/things?a=1',
      );
    },
  );

  // PO-F215-1 NEW-1: a '?' earlier in the same text used to merge into the
  // query name ("failed?code"), so the exact-word check failed OPEN. The
  // value must not appear in the output; the exact surviving shape is not
  // pinned (prose is never a query and may be left in place).
  it.each([
    'callback failed? https://idp.example/cb?code=SECRETVAL',
    'is the link right? https://po.example/accept?invite=SECRETVAL',
    'retry? GET https://cdn.example/obj?sig=SECRETVAL&x=1',
  ])('PO-F215-1 NEW-1 strips a secret that follows a stray question mark: %s', (input) => {
    expect(redactText(input)).not.toContain('SECRETVAL');
  });

  it('PO-F215-1 NEW-1 keeps a query name whose prose separator is CR/LF', () => {
    expect(redactText('https://po.example/x\r\n?code=SECRETVAL&country_code=US')).toBe(
      'https://po.example/x\r\n?country_code=US',
    );
  });

  // PO-F215-1 NEW-1b: a tab (like a space) may sit between the '?'/'&' and the
  // name and must not stop the scan; the exact-word check splits '\tcode'
  // down to the word 'code', so its value is stripped. CR/LF stay boundaries.
  it.each(['x? \tcode=SECRETVAL', 'x?\tcode=SECRETVAL', 'retry?\tsig=SECRETVAL&y=1'])(
    'PO-F215-1 NEW-1b strips a tab-separated exact-word secret: %s',
    (input) => {
      const out = redactText(input);
      expect(out).not.toContain('SECRETVAL');
    },
  );

  it('PO-F215-1 NEW-1b keeps safe names and prose that contain a tab', () => {
    expect(redactText('x?\tcountry_code=US&barcode=123')).toBe('x?\tcountry_code=US&barcode=123');
    expect(redactText('What\thappened? The session expired for the user, retry later')).toBe(
      'What\thappened? The session expired for the user, retry later',
    );
  });

  it('PO-F215-1 NEW-1 keeps safe names and prose that contain a question mark', () => {
    expect(redactText('https://po.example/x?country_code=US&ticket=SECRETVAL&barcode=123')).toBe(
      'https://po.example/x?country_code=US&barcode=123',
    );
    expect(redactText('What happened? The session expired for the user, retry later')).toBe(
      'What happened? The session expired for the user, retry later',
    );
  });

  it.each([
    'accesstoken',
    'refreshtoken',
    'authtoken',
    'idtoken',
    'sessiontoken',
    'clientsecret',
    'apitoken',
    'privatekey',
    'newpassword',
    'authorization',
    'usercredential',
    'serviceSession',
    'jwtBearer',
    'AcCeSsToKeN',
    'clientSecret',
    '%61ccess%74oken',
    '%2561ccess%2574oken',
    '%63lient%73ecret',
    '%2563lient%2573ecret',
  ])('redacts core secret substring in query name %s', (name) => {
    const input = `/api/v1/things?${name}=example-value&a=1`;
    expect(redactText(input)).toBe('/api/v1/things?a=1');
    expect(redactRequestUrl(input)).toBe('/api/v1/things?a=1');
  });

  it.each([2, 3, 6])('redacts a secret name encoded %i times', (depth) => {
    const name = Array.from({ length: depth - 1 }).reduce<string>(
      (encoded) => encodeURIComponent(encoded),
      '%74%6F%6B%65%6E',
    );
    expect(redactText(`/api/v1/things?${name}=example-value&a=1`)).toBe('/api/v1/things?a=1');
  });

  it.each([1, 2])('keeps a safe name encoded %i times', (depth) => {
    const name = Array.from({ length: depth - 1 }).reduce<string>(
      (encoded) => encodeURIComponent(encoded),
      'a%62',
    );
    expect(redactText(`/api/v1/things?${name}=1&token=example-value`)).toBe(
      `/api/v1/things?${name}=1`,
    );
  });

  it.each(['%74%6F%6B%65%6E', '%54o%4BeN', '%ZZ'])(
    'redacts encoded or malformed query name %s and keeps safe names',
    (name) => {
      expect(redactText(`/api/v1/things?${name}=example-value&a=1`)).toBe('/api/v1/things?a=1');
    },
  );

  it('keeps an encoded safe query name and its value', () => {
    expect(redactText('/api/v1/things?a%62=1&token=example-value')).toBe('/api/v1/things?a%62=1');
  });
  it('drops accessKey / secretKey / signature params', () => {
    const out = redactText('https://h/b/k?accessKey=AKIA123&secretKey=zzz&signature=abc&keep=1');
    expect(out).not.toContain('AKIA123');
    expect(out).not.toContain('zzz');
    expect(out).not.toContain('abc');
    expect(out).toContain('keep=1');
  });

  it('drops SigV4 carriers (X-Amz-Credential / Signature / Security-Token)', () => {
    const out = redactText(
      'https://h/b/k?X-Amz-Algorithm=AWS4&X-Amz-Credential=AKIA%2F2026&X-Amz-Signature=deadbeef&X-Amz-Security-Token=tok',
    );
    expect(out).not.toContain('AKIA');
    expect(out).not.toContain('deadbeef');
    expect(out).not.toContain('tok');
    expect(out).toContain('X-Amz-Algorithm=AWS4');
  });

  it('keeps a valid query when the first param is secret', () => {
    expect(redactText('https://h/b?signature=x&keep=1')).toBe('https://h/b?keep=1');
  });

  it('removes the "?" when the only param is secret', () => {
    expect(redactText('https://h/b?signature=x')).toBe('https://h/b');
  });

  it('removes a trailing secret param without leaving a dangling "&"', () => {
    expect(redactText('https://h/b?keep=1&signature=x')).toBe('https://h/b?keep=1');
  });

  it('collapses consecutive secret params', () => {
    expect(redactText('https://h/b?a=1&signature=x&secretKey=y&b=2')).toBe('https://h/b?a=1&b=2');
  });

  // PO-F215-1 NEW-2: redactText used to re-slice the string on every removal
  // (quadratic; 640 KB took ~18 s). The one-pass rewrite must redact 640 KB of
  // '&token=x' repeats well under 100 ms. A generous <500 ms bound is used for
  // busy CI runners (measured ~50 ms locally on the runner host).
  it('PO-F215-1 NEW-2 redacts 640 KB of repeated secret params in one pass', () => {
    const unit = '&token=x';
    const count = Math.ceil((640 * 1024) / unit.length);
    const input = `https://h/b?a=1${unit.repeat(count)}`;
    const start = performance.now();
    const out = redactText(input);
    const elapsed = performance.now() - start;
    expect(out).not.toContain('token=x');
    expect(out).toContain('a=1');
    expect(elapsed).toBeLessThan(500);
  });

  it('scans a long query with repeated secret and safe names', () => {
    const pairs = Array.from({ length: 1000 }, (_, i) => `keep${i}=v${i}&token=hidden${i}`);
    const input = `/api/v1/things?${pairs.join('&')}`;
    const expected = `/api/v1/things?${pairs.map((_, i) => `keep${i}=v${i}`).join('&')}`;
    expect(redactRequestUrl(input)).toBe(expected);
  });

  it('resumes the query scan at each removed span', () => {
    const pairs = Array.from({ length: 120 }, (_, i) => `keep${i}=v${i}&token=hidden${i}`);
    const input = `/api/v1/things?${pairs.join('&')}`;
    const expected = `/api/v1/things?${pairs.map((_, i) => `keep${i}=v${i}`).join('&')}`;
    const originalExec = RegExp.prototype.exec;
    let queryScans = 0;
    const execSpy = jest.spyOn(RegExp.prototype, 'exec').mockImplementation(function (
      value: string,
    ) {
      if (this.source.startsWith('([?&])(')) queryScans++;
      return originalExec.call(this, value);
    });

    try {
      expect(redactRequestUrl(input)).toBe(expected);
    } finally {
      execSpy.mockRestore();
    }
    // Two passes are expected here; restarting at zero after each removal
    // would rescan the growing safe prefix and exceed this linear bound.
    expect(queryScans).toBeLessThan(pairs.length * 5);
  });

  // PO146-R2-1 (grok P1): password= in URL query form was not stripped.
  it('drops a password= query param and keeps the rest of the query', () => {
    const out = redactText('postgresql://db:5432/x?user=app&password=s3cret&sslmode=require');
    expect(out).not.toContain('s3cret');
    expect(out).toContain('sslmode=require');
  });

  it('drops every param whose name contains a secret keyword', () => {
    const out = redactText(
      'https://h/b?passwd=zz1&pwd=zz2&token=zz3&apikey=zz4&credential=zz5&signature=zz6&keep=1',
    );
    for (const secret of ['zz1', 'zz2', 'zz3', 'zz4', 'zz5', 'zz6']) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain('keep=1');
  });

  // PO146-R3-2: the value class must stop at the closing quote so a secret
  // param inside JSON text does not swallow the rest of the object.
  it('stops a secret param value at the closing quote in JSON text (PO146-R3-2)', () => {
    const input = '{"url":"https://h/x?token=abc","n":2}';
    const out = redactText(input);
    expect(out).toBe('{"url":"https://h/x","n":2}');
    const parsed = JSON.parse(out) as { url: string; n: number };
    expect(parsed.url).toBe('https://h/x');
    expect(parsed.n).toBe(2);
  });
});

describe('redactText: libpq keyword form', () => {
  // PO146-R2-1 (grok P1): a conninfo string (`name=value` pairs separated by
  // spaces) with password=... was passed through untouched.
  it('drops password= from a space-separated conninfo string', () => {
    const out = redactText('host=db port=5432 user=app password=s3cret dbname=projectops');
    expect(out).not.toContain('s3cret');
    expect(out).toContain('host=db');
    expect(out).toContain('dbname=projectops');
  });

  it('is case-insensitive and covers passwd/pwd/token/key variants', () => {
    const out = redactText(
      'user=app PASSWORD=S3cret passwd=zz1 pwd=zz2 token=zz3 apikey=zz4 credential=zz5 signature=zz6 keep=1',
    );
    for (const secret of ['S3cret', 'zz1', 'zz2', 'zz3', 'zz4', 'zz5', 'zz6']) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain('keep=1');
  });
});

describe('redactText: quoted keyword values (PO146-R3-3)', () => {
  it('redacts password="..." with spaces in the value', () => {
    const out = redactText('retry password="my secret value" host=db now');
    expect(out).toBe('retry password="[REDACTED]" host=db now');
  });

  it('redacts password: "..." with a space after the colon', () => {
    const out = redactText('config says password: "my secret value"');
    expect(out).not.toContain('my secret value');
  });

  it('redacts "password":"..." in JSON and keeps the object parseable', () => {
    const out = redactText('{"password":"my secret","n":3}');
    expect(out).not.toContain('my secret');
    const parsed = JSON.parse(out) as { password: string; n: number };
    expect(parsed.password).toBe('[REDACTED]');
    expect(parsed.n).toBe(3);
  });

  // PO146-R4-1: escaped (JSON-in-JSON) quoted values must not leak.
  it('redacts password=\\"...\\" inside a JSON string value (PO146-R4-1)', () => {
    const input = JSON.stringify({ msg: 'conn password="my secret" host=db' });
    const out = redactText(input);
    expect(out).toBe('{"msg":"conn password=\\"[REDACTED]\\" host=db"}');
    expect(out).not.toContain('my secret');
    expect(out).not.toContain('secret');
    const parsed = JSON.parse(out) as { msg: string };
    expect(parsed.msg).toBe('conn password="[REDACTED]" host=db');
  });

  it('redacts password: \\"...\\" with a space after the colon (PO146-R4-1)', () => {
    const input = JSON.stringify({ msg: 'x password: "my secret" y' });
    const out = redactText(input);
    expect(out).toBe('{"msg":"x password: \\"[REDACTED]\\" y"}');
    expect(out).not.toContain('my secret');
    expect(out).not.toContain('secret');
    const parsed = JSON.parse(out) as { msg: string };
    expect(parsed.msg).toBe('x password: "[REDACTED]" y');
  });

  // PO146-R4-2: single-quoted values with spaces leaked their tail.
  it("redacts password='...' with spaces in the value (PO146-R4-2)", () => {
    const out = redactText("retry password='my secret value' host=db now");
    expect(out).toBe("retry password='[REDACTED]' host=db now");
    expect(out).not.toContain('my secret value');
    expect(out).not.toContain('secret');
  });

  it("redacts password: '...' and 'password':'...' forms (PO146-R4-2)", () => {
    expect(redactText("config says password: 'my secret value'")).toBe(
      "config says password: '[REDACTED]'",
    );
    expect(redactText("{'password':'my secret','n':3}")).toBe("{'password':'[REDACTED]','n':3}");
  });

  // PO146-R5-1: an escaped KEY (JSON-in-JSON-in-string) leaked completely.
  it('redacts an escaped key in JSON-in-JSON (PO146-R5-1)', () => {
    const input = JSON.stringify({ m: JSON.stringify({ password: 'hunter2' }) });
    const out = redactText(input);
    expect(out).toBe(JSON.stringify({ m: JSON.stringify({ password: '[REDACTED]' }) }));
    expect(out).not.toContain('hunter2');
    const outer = JSON.parse(out) as { m: string };
    expect(JSON.parse(outer.m)).toEqual({ password: '[REDACTED]' });
  });

  it('redacts an escaped key with spaces in the value (PO146-R5-1)', () => {
    const input = JSON.stringify({ m: JSON.stringify({ password: 'my secret value' }) });
    const out = redactText(input);
    expect(out).toBe(JSON.stringify({ m: JSON.stringify({ password: '[REDACTED]' }) }));
    expect(out).not.toContain('my secret value');
    const outer = JSON.parse(out) as { m: string };
    expect(JSON.parse(outer.m)).toEqual({ password: '[REDACTED]' });
  });

  it('redacts token/secret/api_key escaped keys in the same shape (PO146-R5-1)', () => {
    for (const key of ['token', 'secret', 'api_key']) {
      const input = JSON.stringify({ m: JSON.stringify({ [key]: 'hunter2' }) });
      const out = redactText(input);
      expect(out).toBe(JSON.stringify({ m: JSON.stringify({ [key]: '[REDACTED]' }) }));
      expect(out).not.toContain('hunter2');
      const outer = JSON.parse(out) as { m: string };
      expect(JSON.parse(outer.m)).toEqual({ [key]: '[REDACTED]' });
    }
  });

  // PO146-R5-2: depth-2 escaping (two levels of JSON.stringify) is OUT OF
  // SCOPE — the value grammar guarantees only ONE level of JSON-in-JSON.
  // This spec pins today's behaviour; do not extend the regex for depth 2.
  it('pins out-of-scope depth-2 escaped values (PO146-R5-2)', () => {
    const nested = JSON.stringify({
      m: JSON.stringify({ m2: JSON.stringify({ password: 'a b' }) }),
    });
    // Today the escaped-key pass happens to redact this shape cleanly.
    expect(redactText(nested)).toBe(
      JSON.stringify({ m: JSON.stringify({ m2: JSON.stringify({ password: '[REDACTED]' }) }) }),
    );
    // Today the `=` form is dropped whole by the keyword pass (no leak, no
    // marker); neither outcome is guaranteed for other depth-2 shapes.
    expect(redactText('password=\\\\"a b\\\\"')).toBe('');
  });

  // PO146-R6-1 (ReDoS): every backslash run in SECRET_QUOTED is bounded to
  // {0,3}. An unbounded `\\*` backtracked quadratically on long backslash runs
  // (17 s on a 100 KB run; error text can carry user input), so both shapes
  // below must complete well under 50 ms.
  it('is fast on long backslash runs (PO146-R6-1)', () => {
    for (const input of ['\\'.repeat(100_000), '\\"'.repeat(50_000)]) {
      const start = performance.now();
      redactText(input);
      expect(performance.now() - start).toBeLessThan(50);
    }
  });

  // PO146-R7-1 (ReDoS): the SECRET_QUOTED name group is anchored with
  // (?<!\w) and its lead/trail word runs are bounded to {0,64}. The old
  // unanchored `\w*…\w*` backtracked super-linearly on long word runs
  // (100 KB of "a" took 8.7–11.2 s; "password" x1250 took ~84 s), so every
  // shape below must complete well under 100 ms.
  it('is fast on long word runs (PO146-R7-1)', () => {
    const inputs = [
      'a'.repeat(100_000),
      'deadbeef'.repeat(25_000),
      'password'.repeat(5_000),
      'password="' + 'a'.repeat(100_000),
    ];
    for (const input of inputs) {
      const start = performance.now();
      redactText(input);
      expect(performance.now() - start).toBeLessThan(100);
    }
  });

  it('keeps an escaped quote inside the value from breaking JSON (PO146-R4-1)', () => {
    const input = '{"password":"pa\\"ss word","n":1}';
    const out = redactText(input);
    expect(out).toBe('{"password":"[REDACTED]","n":1}');
    expect(out).not.toContain('ss word');
    const parsed = JSON.parse(out) as { password: string; n: number };
    expect(parsed.password).toBe('[REDACTED]');
    expect(parsed.n).toBe(1);
  });
});

describe('redactError: thrown values', () => {
  it('renders an Error message redacted', () => {
    const err = new Error('connect postgresql://u:REMOVED@db:5432/x refused');
    const out = redactError(err);
    expect(out).not.toContain('s3cret');
    expect(out).toContain('refused');
  });

  it('redacts a Prisma-shaped Error whose message carries password= (PO146-R2-1)', () => {
    const err = Object.assign(
      new Error("Can't reach database server host=db port=5432 user=app password=s3cret"),
      { code: 'P1001' },
    );
    const out = redactError(err);
    expect(out).not.toContain('s3cret');
    expect(out).toContain('code=P1001');
  });

  it('redacts a DSN with reserved characters in the password (PO146-R2-1)', () => {
    const err = new Error("Can't reach database server at `postgresql://app:REMOVED@ss/w#rd@db:5432`");
    const out = redactError(err);
    expect(out).not.toContain('p@ss');
    expect(out).not.toContain('w#rd');
    expect(out).toContain('postgresql://[REDACTED]@db:5432');
  });

  it('keeps non-secret diagnostic fields from a MinIO-style error', () => {
    const err = Object.assign(new Error('Access Denied'), {
      code: 'AccessDenied',
      statusCode: 403,
    });
    const out = redactError(err);
    expect(out).toContain('AccessDenied');
    expect(out).toContain('statusCode=403');
  });

  it('never throws on exotic input', () => {
    const circular: any = {};
    circular.self = circular;
    expect(() => redactError(circular)).not.toThrow();
    expect(redactError(null)).toBe('null');
    expect(redactError(undefined)).toBe('undefined');
    expect(redactError('plain string')).toBe('plain string');
  });
});

describe('redactRequestUrl: client-signup invite token (PO-SSO-2)', () => {
  // PO-F215-1 NEW-4: pin the safe names that look like (but are not) secret
  // carriers. barcode / postcode / encoder / invitee must stay KEPT even
  // though they share substrings or neighbours with secret terms.
  it.each([
    'assignedToId',
    'assigneeId',
    'country_code',
    'barcode',
    'postcode',
    'encoder',
    'invitee',
  ])('keeps ordinary query name %s and its value', (name) => {
    const input = `/api/v1/things?${name}=visible&token=example-value`;
    expect(redactRequestUrl(input)).toBe(`/api/v1/things?${name}=visible`);
    expect(redactText(input)).toBe(`/api/v1/things?${name}=visible`);
  });
  it.each([2, 3, 6])('redacts a secret request name encoded %i times', (depth) => {
    const name = Array.from({ length: depth - 1 }).reduce<string>(
      (encoded) => encodeURIComponent(encoded),
      '%74%6F%6B%65%6E',
    );
    expect(redactRequestUrl(`/api/v1/things?${name}=example-value&a=1`)).toBe('/api/v1/things?a=1');
  });

  it.each([1, 2])('keeps a safe request name encoded %i times', (depth) => {
    const name = Array.from({ length: depth - 1 }).reduce<string>(
      (encoded) => encodeURIComponent(encoded),
      'a%62',
    );
    expect(redactRequestUrl(`/api/v1/things?${name}=1&token=example-value`)).toBe(
      `/api/v1/things?${name}=1`,
    );
  });

  it.each(['%74%6F%6B%65%6E', '%54o%4BeN', '%ZZ', 'X-%41mz-Date'])(
    'redacts encoded or malformed request parameter name %s',
    (name) => {
      expect(redactRequestUrl(`/api/v1/things?${name}=example-value&a=1`)).toBe(
        '/api/v1/things?a=1',
      );
    },
  );
  it.each(['token', 'key', 'secret', 'code', 'invite', 'ticket', 'sig', 'signature', 'X-Amz-Date'])(
    'removes secret query parameter %s while keeping safe parameters',
    (name) => {
      const redacted = redactRequestUrl(`/api/v1/things?${name}=example-value&a=1`);
      expect(redacted).not.toContain('example-value');
      expect(redacted).toContain('a=1');
    },
  );
  // PO-F215-1 NEW-3: '?cookie=VALUE' was logged verbatim; cookie is a
  // credential carrier and must be stripped by name.
  it('PO-F215-1 NEW-3 strips a ?cookie= query param', () => {
    expect(redactText('/api/v1/things?cookie=SECRETVAL&a=1')).toBe('/api/v1/things?a=1');
    expect(redactRequestUrl('/api/v1/things?cookie=SECRETVAL&a=1')).toBe('/api/v1/things?a=1');
  });
  it('replaces the invite token in the path with the marker, keeping the route', () => {
    expect(redactRequestUrl('/auth/client-signup/inv_abc123')).toBe(
      '/auth/client-signup/[REDACTED]',
    );
  });

  it('redacts the token when the path is embedded in a longer log line', () => {
    expect(redactRequestUrl('POST /auth/client-signup/inv_abc123 500 - join failed')).toBe(
      'POST /auth/client-signup/[REDACTED] 500 - join failed',
    );
  });

  it('redacts the token when it also appears in a query string', () => {
    expect(redactRequestUrl('/auth/client-signup/inv_abc123?next=/x')).toBe(
      '/auth/client-signup/[REDACTED]?next=/x',
    );
  });

  it('leaves other path segments untouched', () => {
    expect(redactRequestUrl('/api/v1/projects/prj-42')).toBe('/api/v1/projects/prj-42');
    expect(redactRequestUrl('/auth/register')).toBe('/auth/register');
  });

  it('leaves a trailing slash and empty-ish shapes alone', () => {
    expect(redactRequestUrl('/auth/client-signup/')).toBe('/auth/client-signup/');
    expect(redactRequestUrl('')).toBe('');
  });
});

// PO-LOGLEAK-1 (PO-LL-3): configured service URLs are logged on upstream
// failures (assistant/triage/accounting-ops/uc-registry/entitlements
// clients). redactText must mask credentials carried by such URLs.
describe('redactText: configured service URLs in error lines (PO-LL-3)', () => {
  it('masks user:pass@ and ?api_key= in a logged service URL', () => {
    const line =
      'triage: embeddings upstream failed ' +
      'url=https://infer-user:s3cretPass@gateway.example.com/v1/embeddings?api_key=AK-SECRET-123 status=502';
    const out = redactText(line);
    expect(out).not.toContain('s3cretPass');
    expect(out).not.toContain('infer-user');
    expect(out).not.toContain('AK-SECRET-123');
    expect(out).toContain('https://[REDACTED]@gateway.example.com/v1/embeddings');
    expect(out).toContain('status=502');
  });

  it('masks an api_key query param without userinfo', () => {
    const out = redactText(
      'Brigade unreachable at https://brigade.example.com/chat?api_key=SECRET456: fetch failed',
    );
    expect(out).not.toContain('SECRET456');
    expect(out).toContain('https://brigade.example.com/chat');
    expect(out).toContain('fetch failed');
  });
});
