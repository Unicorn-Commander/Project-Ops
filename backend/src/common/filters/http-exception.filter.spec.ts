import { BadRequestException, Logger } from '@nestjs/common';
import { AllExceptionsFilter } from './http-exception.filter';

function run(exception: unknown) {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const host = {
    switchToHttp: () => ({
      getResponse: () => ({ status }),
      getRequest: () => ({ method: 'GET', url: '/x?token=abc', path: '/x' }),
    }),
  } as any;
  new AllExceptionsFilter().catch(exception, host);
  return { status, body: json.mock.calls[0][0] };
}

describe('AllExceptionsFilter (F86: not registered today; must not leak if it is)', () => {
  beforeEach(() => jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('a non-HTTP error gets the fixed 500 body, no error text, no query string', () => {
    const { status, body } = run(new Error('connect ECONNREFUSED 10.20.30.40:5432'));
    expect(status).toHaveBeenCalledWith(500);
    expect(body.message).toBe('Internal server error');
    expect(body.path).toBe('/x');
    expect(JSON.stringify(body)).not.toMatch(/10\.20|ECONN|token/);
  });

  it('an HttpException keeps its own message', () => {
    const { status, body } = run(new BadRequestException('title is required'));
    expect(status).toHaveBeenCalledWith(400);
    expect(body.message).toBe('title is required');
  });
});
