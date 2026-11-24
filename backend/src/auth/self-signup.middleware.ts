import { Injectable, NestMiddleware } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NextFunction, Request, Response } from 'express';
import { selfSignupDisabled } from '../common/workspace/feature-flags';

/**
 * True for the open register POST and the customer-portal invitation signup
 * POST. GET pages are not included.
 */
export function isSelfSignupRequest(method: string | undefined, url: string | undefined): boolean {
  if (!method || method.toUpperCase() !== 'POST' || !url) return false;
  const path = url.split('?')[0];
  return /\/auth\/register\/?$/.test(path) || /\/auth\/client-signup(\/[^/]+)?\/?$/.test(path);
}

/**
 * SELF_SIGNUP_DISABLED defaults OFF. While it is off this middleware calls
 * next() and the routes keep their current behavior. While it is on, the
 * self sign-up POSTs answer 404 and do not create an account.
 */
@Injectable()
export class SelfSignupDisabledMiddleware implements NestMiddleware {
  constructor(private readonly config: ConfigService) {}

  use(req: Request, res: Response, next: NextFunction): void {
    if (!selfSignupDisabled((key) => this.config.get<string>(key))) {
      next();
      return;
    }
    if (!isSelfSignupRequest(req.method, req.originalUrl || req.url)) {
      next();
      return;
    }
    res
      .status(404)
      .type('application/json')
      .send(JSON.stringify({ statusCode: 404, message: 'Not Found', error: 'Not Found' }));
  }
}
