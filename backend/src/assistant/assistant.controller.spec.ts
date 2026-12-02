import { AssistantController, ASSISTANT_CHAT_FAILED } from './assistant.controller';

const user = {
  id: 'u1',
  email: 'user@example.com',
} as any;

/**
 * PO-SEAT-4: a failed assistant turn returns a fixed message; the raw error
 * (Brigade URL, status detail, stack) goes to the server log only, redacted.
 */
describe('AssistantController.chat failure path (PO-SEAT-4)', () => {
  const brigadeDetail = 'Brigade upstream 502 from https://brigade.internal.example.com/api/v1';

  function makeController(chatImpl: jest.Mock) {
    const assistant = { chat: chatImpl } as any;
    const controller = new AssistantController(assistant);
    const error = jest.fn();
    const logger = {
      error: (message: string) => error(message),
      warn: jest.fn(),
      log: jest.fn(),
      debug: jest.fn(),
    };
    (controller as any).logger = logger;
    return { controller, error, logger };
  }

  it('returns the fixed message and never the raw error text', async () => {
    const failing = new Error(brigadeDetail);
    const { controller, error } = makeController(
      jest.fn(async () => {
        throw failing;
      }),
    );

    const result = await controller.chat({ user } as any, { message: 'hello' } as any);

    expect(result).toEqual({ content: '', error: ASSISTANT_CHAT_FAILED });
    expect(JSON.stringify(result)).not.toContain(brigadeDetail);
    expect(JSON.stringify(result)).not.toContain('brigade.internal.example.com');
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('logs the raw error (redacted) at error level for the operator', async () => {
    const failing = new Error(brigadeDetail);
    const { controller, error } = makeController(
      jest.fn(async () => {
        throw failing;
      }),
    );

    await controller.chat({ user } as any, { message: 'hello' } as any);

    const logged = error.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain(user.email);
    expect(logged).toContain(brigadeDetail);
  });

  it('a working turn passes the reply through untouched', async () => {
    const reply = { content: 'Hi Ada', messageId: 'm1' };
    const { controller } = makeController(jest.fn(async () => reply));

    await expect(controller.chat({ user } as any, { message: 'hello' } as any)).resolves.toBe(
      reply,
    );
  });
});
