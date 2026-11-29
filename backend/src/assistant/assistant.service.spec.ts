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
    // With a key the missing-key refusal is gone; the call proceeds to the
    // Brigade endpoint (which rejects the test key) — whatever comes back,
    // it must not be the missing-key message.
    let message = '';
    try {
      await svc.chat(user, { message: 'hello' });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toContain('not configured yet');
    expect(message).not.toContain('BRIGADE_API_KEY');
  });
});
