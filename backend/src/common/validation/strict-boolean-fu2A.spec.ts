import { ArgumentMetadata, BadRequestException, ValidationPipe } from '@nestjs/common';
import { UpdateTaskStatusDto } from '../../tasks/dto/update-task-status.dto';
import { CreateTimeEntryDto } from '../../time-tracking/dto/create-time-entry.dto';
import { QueryTimeEntriesDto } from '../../time-tracking/dto/query-time-entries.dto';
import { CreateCommentDto } from '../../comments/dto/create-comment.dto';
import { CreateSavedViewDto } from '../../saved-views/dto/create-saved-view.dto';
import { CreateCustomFieldDto } from '../../custom-fields/dto/create-custom-field.dto';
import { CloneProjectDto } from '../../projects/dto/clone-project.dto';
import { UpdateDocumentDto } from '../../documents/dto/update-document.dto';
import { globalValidationPipeOptions } from '../http/validation-pipe-options';

/**
 * PO-VALPIPE-FU-2A: @StrictBoolean() on the remaining boolean DTO fields
 * (tasks, time-tracking, comments, saved views, custom fields, projects,
 * documents). The pipe is built from the SAME shared options main.ts installs
 * (common/http/validation-pipe-options.ts), so this is the production path.
 *
 * Body DTOs (@StrictBoolean()): a JSON body must carry REAL booleans. true/
 * false pass; the string 'true' and any other non-boolean (e.g. 'not-a-bool')
 * is returned unchanged so @IsBoolean rejects it with a 400 naming the field.
 *
 * The query DTO (@StrictBoolean({ fromString: true }), ArgumentMetadata.type
 * === 'query'): the wire strings 'true'/'false' map to real booleans; anything
 * else (e.g. 'not-a-bool') is still rejected with a 400.
 *
 * RED: remove the @StrictBoolean() decorators from these DTOs and the
 * 'not-a-bool' / string-'true' body cases flip to accepted (coerced to true)
 * -> this spec fails.
 */
describe('@StrictBoolean() on the FU-2A DTO fields under the production ValidationPipe', () => {
  const pipe = new ValidationPipe(globalValidationPipeOptions);

  const run = (body: unknown, dto: new () => unknown, type: 'body' | 'query' = 'body') => {
    const meta: ArgumentMetadata = { type, metatype: dto, data: '' };
    return pipe.transform(body, meta);
  };

  const expect400 = async (
    body: unknown,
    dto: new () => unknown,
    field: string,
    type: 'body' | 'query' = 'body',
  ) => {
    let e: unknown;
    try {
      await run(body, dto, type);
    } catch (err) {
      e = err;
    }
    expect(e).toBeInstanceOf(BadRequestException);
    const resp = (e as BadRequestException)?.getResponse();
    const m = (resp as { message?: unknown })?.message;
    const joined = (Array.isArray(m) ? m.map(String) : [String(m)]).join(' ');
    expect(joined).toMatch(new RegExp(`${field} must be a boolean value`));
  };

  const expectPasses = async (
    body: unknown,
    dto: new () => unknown,
    field: string,
    expected: boolean,
    type: 'body' | 'query' = 'body',
  ) => {
    const out = (await run(body, dto, type)) as Record<string, unknown>;
    expect(out[field]).toBe(expected);
  };

  // One body DTO per module where possible, plus the query DTO. `base` carries
  // the other required fields so the only thing under test is the boolean.
  // `fromString` mirrors the decorator: true only for the query DTO.
  const cases: Array<{
    name: string;
    field: string;
    dto: new () => unknown;
    base: Record<string, unknown>;
    type: 'body' | 'query';
    fromString: boolean;
  }> = [
    {
      name: 'UpdateTaskStatusDto.force (tasks)',
      field: 'force',
      dto: UpdateTaskStatusDto,
      base: { status: 'COMPLETED' },
      type: 'body',
      fromString: false,
    },
    {
      name: 'CreateTimeEntryDto.billable (time-tracking)',
      field: 'billable',
      dto: CreateTimeEntryDto,
      base: {},
      type: 'body',
      fromString: false,
    },
    {
      name: 'CreateCommentDto.isInternal (comments)',
      field: 'isInternal',
      dto: CreateCommentDto,
      base: { projectId: 'project-1', content: 'hello' },
      type: 'body',
      fromString: false,
    },
    {
      name: 'CreateSavedViewDto.shared (saved-views)',
      field: 'shared',
      dto: CreateSavedViewDto,
      base: { scope: 'projects', name: 'My view', config: {} },
      type: 'body',
      fromString: false,
    },
    {
      name: 'CreateCustomFieldDto.required (custom-fields)',
      field: 'required',
      dto: CreateCustomFieldDto,
      base: { entity: 'TASK', label: 'Priority Tier', type: 'SELECT' },
      type: 'body',
      fromString: false,
    },
    {
      name: 'CloneProjectDto.includeTasks (projects)',
      field: 'includeTasks',
      dto: CloneProjectDto,
      base: {},
      type: 'body',
      fromString: false,
    },
    {
      name: 'UpdateDocumentDto.isClientVisible (documents)',
      field: 'isClientVisible',
      dto: UpdateDocumentDto,
      base: {},
      type: 'body',
      fromString: false,
    },
    {
      name: 'QueryTimeEntriesDto.billable (time-tracking query)',
      field: 'billable',
      dto: QueryTimeEntriesDto,
      base: {},
      type: 'query',
      fromString: true,
    },
  ];

  describe.each(cases)('$name', ({ field, dto, base, type, fromString }) => {
    it(`rejects 'not-a-bool' with 400 naming ${field}`, async () => {
      await expect400({ ...base, [field]: 'not-a-bool' }, dto, field, type);
    });

    if (fromString) {
      it('maps the strings true/false to real booleans (query wire strings)', async () => {
        const wire: Array<[unknown, boolean]> = [
          ['true', true],
          ['false', false],
        ];
        for (const [value, expected] of wire) {
          await expectPasses({ ...base, [field]: value }, dto, field, expected, type);
        }
      });
    } else {
      it(`rejects the string 'true' with 400 (a body must carry a real boolean)`, async () => {
        await expect400({ ...base, [field]: 'true' }, dto, field, type);
      });
    }

    it('accepts real booleans true and false', async () => {
      const wire: Array<[unknown, boolean]> = [
        [true, true],
        [false, false],
      ];
      for (const [value, expected] of wire) {
        await expectPasses({ ...base, [field]: value }, dto, field, expected, type);
      }
    });
  });
});
