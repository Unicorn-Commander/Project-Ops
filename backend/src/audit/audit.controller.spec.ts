import { AuditController } from './audit.controller';

/**
 * PO-DOS-L2 (1b-2): meta.page echoed the raw `page` query param, so a caller
 * asking for page=0 (or a negative page) got a response claiming page=0 while
 * the query actually skipped nothing (page 1). The meta must report the page
 * that was actually served, i.e. the clamped value.
 */
function makeController() {
  const findAll = jest.fn(async () => ({ logs: [], total: 0 }));
  const controller = new AuditController({ findAll } as any);
  return { controller, findAll };
}

describe('AuditController.findAll pagination meta', () => {
  it('reports the clamped page, not the raw query value', async () => {
    const { controller, findAll } = makeController();
    const res = await controller.findAll('ws1', {} as any, 0, 50);
    expect(findAll).toHaveBeenCalledWith(
      'ws1',
      expect.anything(),
      expect.objectContaining({ skip: 0, take: 50 }),
    );
    expect((res as any).meta.page).toBe(1);
  });

  it('clamps a negative page to 1', async () => {
    const { controller } = makeController();
    const res = await controller.findAll('ws1', {} as any, -5, 50);
    expect((res as any).meta.page).toBe(1);
  });

  it('passes through a valid page unchanged', async () => {
    const { controller, findAll } = makeController();
    const res = await controller.findAll('ws1', {} as any, 3, 50);
    expect((res as any).meta.page).toBe(3);
    expect(findAll).toHaveBeenCalledWith(
      'ws1',
      expect.anything(),
      expect.objectContaining({ skip: 100, take: 50 }),
    );
  });
});
