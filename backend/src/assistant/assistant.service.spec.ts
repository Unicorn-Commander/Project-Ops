import { AssistantService } from './assistant.service';

const user = {
  id: 'u1',
  email: 'user@example.com',
  firstName: 'Test',
  lastName: 'User',
} as any;

function makeService(apiKey: string | undefined) {
  const config = {
    get: (key: string, fallback?: string) => {
      if (key === 'BRIGADE_API_KEY') return apiKey;
      return fallback;
    },
  };
  return new AssistantService(config as any);
}

/**
 * PO-SEAT-4: when BRIGADE_API_KEY is unset, people get a plain sentence; the
 * operator-facing detail ("which env is missing") goes to the server log only
 * and must never be part of the message shown in the assistant panel.
 */
describe('AssistantService missing BRIGADE_API_KEY (PO-SEAT-4)', () => {
  it('refuses with a plain sentence, no operator detail in the message', async () => {
    const svc = makeService(undefined);
    await expect(svc.chat(user, { message: 'hello' })).rejects.toThrow(
      'The assistant is not available on this instance because it is not configured yet. Please contact your administrator.',
    );
  });

  it('the message never names the env variable or the backend', async () => {
    const svc = makeService(undefined);
    let message = '';
    try {
      await svc.chat(user, { message: 'hello' });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toContain('BRIGADE_API_KEY');
    expect(message).not.toContain('not configured on the backend');
  });

  it('the operator detail is logged, not returned', async () => {
    const svc = makeService(undefined);
    const warn = jest
      .spyOn((svc as any).logger as { warn: (...a: unknown[]) => void }, 'warn')
      .mockImplementation(() => undefined);
    await expect(svc.chat(user, { message: 'hello' })).rejects.toThrow();
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('BRIGADE_API_KEY is not configured');
    warn.mockRestore();
  });

  it('a configured key does not take the refusal path', async () => {
    const svc = makeService('k-test');
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      return { ok: true, json: async () => ({ content: 'ok' }) } as Response;
    }) as unknown as typeof fetch;
    try {
      const result = await svc.chat(user, { message: 'hello' });
      expect(result.content).toBe('ok');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

/**
 * F92-15: the Brigade chat fetch is time-boxed. A hung upstream must reject
 * within the 30 s budget through the same "assistant unreachable" path a
 * network failure already uses, instead of holding the request open forever.
 * The stub never resolves on its own and only rejects when the passed signal
 * aborts, so the test fails if chat() stops passing the signal. The 30 s
 * budget is the production constant; no env override exists in this file.
 */
describe('AssistantService Brigade chat timeout (F92-15)', () => {
  it('sends a timeout signal and a hang takes the unreachable error path', async () => {
    const svc = makeService('k-test');
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(
      (_input: unknown, init: any) =>
        new Promise((_resolve: unknown, reject: (e?: unknown) => void) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), {
            once: true,
          });
        }),
    );
    try {
      await expect(svc.chat(user, { message: 'hello' })).rejects.toThrow(
        'The assistant is unreachable right now. Try again in a moment.',
      );
      expect(fetchMock.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
    } finally {
      fetchMock.mockRestore();
    }
  }, 40_000);
});
