import { Controller, Get, INestApplication, UnauthorizedException } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AuthGuard } from '@nestjs/passport';
import { PassportModule, PassportStrategy } from '@nestjs/passport';
import { Injectable, UseGuards } from '@nestjs/common';
import { ExtractJwt, Strategy } from 'passport-jwt';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { SentryFilter } from './sentry.filter';

const GOOD_KEY = 'fictional-current-session-key';
const OLD_KEY = 'fictional-rotated-out-session-key';
const FRONTEND = 'https://app.example.com';
const STATE_COOKIE = '__Host-po_kc_state';

// Reads the token from the Authorization header OR a po_session cookie, like
// a browser session would present it; verifies with the CURRENT key only.
@Injectable()
class SessionStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor() {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([
        ExtractJwt.fromAuthHeaderAsBearerToken(),
        (req: any) => /(?:^|;\s*)po_session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1] ?? null,
      ]),
      secretOrKey: GOOD_KEY,
      algorithms: ['HS256'],
    });
  }
  validate(payload: any) {
    return payload;
  }
}

@Controller()
class TestController {
  @Get('page')
  @UseGuards(AuthGuard('jwt'))
  page() {
    return { ok: true };
  }
  // stands in for GET /auth/keycloak/callback failing its state check
  @Get('callback')
  callback() {
    throw new UnauthorizedException();
  }
}

const NAV = {
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Dest': 'document',
  Accept: 'text/html,application/xhtml+xml',
};
const XHR = { 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty', Accept: 'application/json' };

describe('PO-AUTH-RAW401-1: browser navigation never ends on a raw 401 body', () => {
  let app: INestApplication;
  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      imports: [PassportModule],
      controllers: [TestController],
      providers: [SessionStrategy],
    }).compile();
    app = mod.createNestApplication();
    app.useGlobalFilters(new (SentryFilter as any)(app.get(HttpAdapterHost), FRONTEND));
    await app.init();
  });
  afterAll(() => app.close());

  const sign = (key: string, expiresIn: string | number) =>
    jwt.sign({ sub: 'u1', po_session: true }, key, { algorithm: 'HS256', expiresIn } as any);

  it('(1) a session signed with the wrong key redirects to sign-in and clears the cookie', async () => {
    const res = await request(app.getHttpServer())
      .get('/page')
      .set(NAV)
      .set('Cookie', [`po_session=${sign(OLD_KEY, 600)}`, `${STATE_COOKIE}=stale`]);
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(new RegExp(`^${FRONTEND}/auth/login\\?`));
    const cleared = ([] as string[]).concat(res.headers['set-cookie'] ?? []).join('\n');
    expect(cleared).toMatch(/po_session=;[^\n]*Expires=Thu, 01 Jan 1970/);
    expect(cleared).toMatch(new RegExp(`${STATE_COOKIE}=;[^\\n]*Expires=Thu, 01 Jan 1970`));
    expect(res.text).not.toContain('statusCode');
  });

  it('(2) an expired session redirects to sign-in and clears the cookie', async () => {
    const res = await request(app.getHttpServer())
      .get('/page')
      .set(NAV)
      .set('Cookie', `po_session=${sign(GOOD_KEY, -60)}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(new RegExp(`^${FRONTEND}/auth/login\\?`));
    expect(([] as string[]).concat(res.headers['set-cookie'] ?? []).join('\n')).toMatch(
      /po_session=;/,
    );
  });

  it('(2b) no session at all on a navigation redirects too', async () => {
    const res = await request(app.getHttpServer()).get('/page').set(NAV);
    expect(res.status).toBe(302);
  });

  it('(3) a failed SSO callback navigation (raw {"message":"Unauthorized"} today) redirects', async () => {
    const res = await request(app.getHttpServer()).get('/callback').set(NAV);
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(new RegExp(`^${FRONTEND}/auth/login\\?sso_error=`));
    expect(res.text).not.toContain('Unauthorized"');
  });

  it('(4) an API request with the same bad cookie keeps its JSON 401', async () => {
    const res = await request(app.getHttpServer())
      .get('/page')
      .set(XHR)
      .set('Cookie', `po_session=${sign(OLD_KEY, 600)}`);
    expect(res.status).toBe(401);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(res.body).toEqual({ message: 'Unauthorized', statusCode: 401 });
    expect(res.headers.location).toBeUndefined();
  });

  it('(4b) a bad bearer sent by a client with an HTML Accept still gets JSON 401', async () => {
    const res = await request(app.getHttpServer())
      .get('/page')
      .set({ Accept: 'text/html' })
      .set('Authorization', `Bearer ${sign(OLD_KEY, 600)}`);
    expect(res.status).toBe(401);
    expect(res.body.statusCode).toBe(401);
  });
});
