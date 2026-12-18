import 'reflect-metadata';
import { Reflector } from '@nestjs/core';
import { ArgumentMetadata, BadRequestException, ValidationPipe } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { TriageController } from './triage.controller';
import { IngestCandidatesDto } from './dto/ingest-candidates.dto';
import { MAX_ITEM_TEXT_CHARS, MAX_INGEST_ITEMS } from './triage.service';
import { globalValidationPipeOptions } from '../common/http/validation-pipe-options';
import { RolesGuard } from '../common/guards/roles.guard';
import { ROLES_KEY } from '../common/decorators/roles.decorator';

/**
 * `RolesGuard` lets a request through when a route carries no `@Roles`
 * metadata, so the two triage READ routes used to be open to every workspace
 * member, CLIENT included. Every triage route must now name its roles.
 */
describe('TriageController role gates', () => {
  const routes = [
    'ingest',
    'inbox',
    'proposals',
    'bulk',
    'approve',
    'reject',
    'createProject',
  ] as const;

  function canActivate(method: (typeof routes)[number], role: UserRole): boolean {
    const handler = TriageController.prototype[method];
    const context = {
      getHandler: () => handler,
      getClass: () => TriageController,
      switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
    } as any;
    return new RolesGuard(new Reflector()).canActivate(context);
  }

  it.each(routes)('%s names ADMIN/MANAGER/STAFF and never CLIENT', (method) => {
    const roles = Reflect.getMetadata(ROLES_KEY, TriageController.prototype[method]);
    expect(roles).toEqual([UserRole.ADMIN, UserRole.MANAGER, UserRole.STAFF]);
  });

  it.each(['inbox', 'proposals'] as const)('%s refuses a CLIENT', (method) => {
    expect(canActivate(method, UserRole.CLIENT)).toBe(false);
  });

  it.each(['inbox', 'proposals'] as const)('%s admits STAFF, MANAGER and ADMIN', (method) => {
    for (const role of [UserRole.STAFF, UserRole.MANAGER, UserRole.ADMIN]) {
      expect(canActivate(method, role)).toBe(true);
    }
  });
});

/**
 * PO-DOS-L4b: the `POST /triage/ingest` body used to be an inline type, so the
 * global ValidationPipe checked nothing on it. It is now `IngestCandidatesDto`,
 * so these tests run bodies through a ValidationPipe built with the SHARED
 * main.ts options (common/http/validation-pipe-options.ts, PR #179) against the
 * DTO, exactly as the production pipe does. A well-formed current-shape body
 * passes unchanged; each capped field at cap+1 is a 400; a missing required
 * field is a 400.
 */
describe('TriageController ingest DTO under the production ValidationPipe', () => {
  const pipe = new ValidationPipe(globalValidationPipeOptions);

  const run = (body: unknown) => {
    const meta: ArgumentMetadata = { type: 'body', metatype: IngestCandidatesDto, data: '' };
    return pipe.transform(body, meta);
  };

  const messagesOf = (e: unknown) => {
    const resp = (e as BadRequestException)?.getResponse();
    const m = (resp as { message?: unknown })?.message;
    return Array.isArray(m) ? m.map(String) : [String(m)];
  };

  const expect400 = async (body: unknown, re?: RegExp) => {
    let e: unknown;
    try {
      await run(body);
    } catch (err) {
      e = err;
    }
    expect(e).toBeInstanceOf(BadRequestException);
    const joined = messagesOf(e).join(' ');
    if (re) expect(joined).toMatch(re);
  };

  // A valid current-shape body: the shape the Meeting-Ops bridge and the MCP
  // `submit_candidate_action_items` tool send (see mcp.tools.ts
  // submitCandidateActionItems + mcp.tools.spec.ts). Per-item owner +
  // sourceActionItemId + sourceType, a body-level sourceType default, and an
  // opaque sourceRef object.
  type WireBody = {
    items: Array<Record<string, unknown>>;
    sourceType?: string;
  };
  const validBody = (): WireBody => ({
    items: [
      {
        text: 'Ship the PO-DOS-L4b triage DTO caps',
        owner: 'Kit (Persephone on Opus 5.5)',
        sourceType: 'MEETING_OPS',
        sourceActionItemId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
        sourceRef: { meetingDate: '2026-11-30', meetingTitle: 'Weekly sync' },
      },
      { text: 'Follow up with the design team', owner: 'Ava (example.com)' },
    ],
    sourceType: 'MEETING_OPS',
  });

  it('L4b: a valid current-shape body passes the production pipe unchanged', async () => {
    const dto = (await run(validBody())) as IngestCandidatesDto;
    expect(dto.items).toHaveLength(2);
    expect(dto.items[0].text).toBe('Ship the PO-DOS-L4b triage DTO caps');
    expect(dto.items[0].owner).toBe('Kit (Persephone on Opus 5.5)');
    expect(dto.items[0].sourceActionItemId).toBe('a1b2c3d4-e5f6-7890-abcd-ef1234567890');
    expect(dto.items[0].sourceRef).toEqual({
      meetingDate: '2026-11-30',
      meetingTitle: 'Weekly sync',
    });
    expect(dto.sourceType).toBe('MEETING_OPS');
  });

  it('L4b: items text over the cap (MAX_ITEM_TEXT_CHARS) is a 400', async () => {
    const body = validBody();
    body.items[0].text = 'x'.repeat(MAX_ITEM_TEXT_CHARS + 1);
    await expect400(body, /text/);
  });

  it('L4b: an item owner over 255 chars is a 400', async () => {
    const body = validBody();
    body.items[0].owner = 'o'.repeat(256);
    await expect400(body, /owner/);
  });

  it('L4b: an item sourceActionItemId over 255 chars is a 400', async () => {
    const body = validBody();
    body.items[0].sourceActionItemId = 'i'.repeat(256);
    await expect400(body, /sourceActionItemId/);
  });

  it('L4b: an item sourceType over 255 chars is a 400', async () => {
    const body = validBody();
    body.items[0].sourceType = 't'.repeat(256);
    await expect400(body, /sourceType/);
  });

  it('L4b: a body-level sourceType over 255 chars is a 400', async () => {
    const body = validBody();
    body.sourceType = 't'.repeat(256);
    await expect400(body, /sourceType/);
  });

  it('L4b: items over the cap (MAX_INGEST_ITEMS) is a 400', async () => {
    const body = validBody();
    body.items = Array.from({ length: MAX_INGEST_ITEMS + 1 }, () => ({
      text: 'x'.repeat(MAX_ITEM_TEXT_CHARS),
    }));
    await expect400(body, /items/);
  });

  it('L4b: an item missing the required text field is a 400', async () => {
    const body = validBody();
    body.items[0] = { owner: 'Ava' };
    await expect400(body, /text/);
  });
});

describe('POST /triage/create-project (MA-1)', () => {
  const pipe = new ValidationPipe(globalValidationPipeOptions);
  // Read the actual route type so replacing the DTO with an inline type fails this test.
  const metatype = Reflect.getMetadata(
    'design:paramtypes',
    TriageController.prototype,
    'createProject',
  )[2];
  const valid = {
    title: 'Launch',
    clientName: 'Example',
    proposalIds: ['44d1c364-e6ba-4b27-ae7f-434677bfffbc'],
  };
  const foreign = {
    organizationId: '15ea07ef-a149-4564-b070-d40b36239bbc',
    flatFeeInvoicedAt: '2020-01-01T00:00:00Z',
  };

  it.each([
    { ...foreign, proposalIds: [] },
    { proposalIds: [] },
    { proposalIds: Array(201).fill(valid.proposalIds[0]) },
    { proposalIds: ['invalid'] },
    { organizationId: foreign.organizationId },
    { flatFeeInvoicedAt: foreign.flatFeeInvoicedAt },
    { id: 'pinned' },
    { billByDefault: true },
    { defaultBillRate: 100 },
    { budgetHours: 12 },
    { budgetAmount: 50 },
    { roundingMode: 'UP' },
    { completedAt: foreign.flatFeeInvoicedAt },
    { priority: null },
    { priority: 'unknown' },
  ])('refuses %j before project creation', async (extra) => {
    const createProjectFromUnassigned = jest.fn();
    const controller = new TriageController({ createProjectFromUnassigned } as any, {} as any);
    const submit = async () => {
      const dto = await pipe.transform({ ...valid, ...extra }, { type: 'body', metatype });
      return controller.createProject('ws', { role: UserRole.STAFF } as any, dto);
    };
    await expect(submit()).rejects.toBeInstanceOf(BadRequestException);
    expect(createProjectFromUnassigned).not.toHaveBeenCalled();
  });

  it('accepts the project fields used by the triage modal', async () => {
    await expect(pipe.transform(valid, { type: 'body', metatype })).resolves.toEqual(valid);
    const body = { ...valid, description: 'First release', priority: 'HIGH' };
    await expect(pipe.transform(body, { type: 'body', metatype })).resolves.toEqual(body);
  });
});
