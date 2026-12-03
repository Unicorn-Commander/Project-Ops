import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';
import { MAX_EXPORT_ROWS } from './reports.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { TimeTrackingEnabledGuard } from '../common/workspace/time-tracking-enabled.guard';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';

/**
 * PO-DOS-L3: the export route used to carry @Header text/csv +
 * Content-Disposition on the METHOD, so the 400 over MAX_EXPORT_ROWS was
 * served as a CSV attachment (clients saved the error text as a .csv file).
 * The headers are now set in the handler after the rows are ready, so the
 * over-cap 400 is plain JSON with no Content-Disposition.
 */
describe('GET /time-reports/export.csv headers (PO-DOS-L3)', () => {
  let app: INestApplication;
  let service: { exportCsv: jest.Mock };

  beforeEach(async () => {
    service = { exportCsv: jest.fn() };
    const mod = await Test.createTestingModule({
      controllers: [ReportsController],
      providers: [{ provide: ReportsService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(TimeTrackingEnabledGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(WorkspaceMembershipGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    app.use((req: any, _res: any, next: any) => {
      req.user = { id: 'u-staff', role: 'STAFF' };
      req.workspaceId = 'ws-a';
      next();
    });
    await app.init();
  });
  afterEach(() => app.close());

  it('over-cap export answers 400 JSON with NO Content-Disposition', async () => {
    service.exportCsv.mockRejectedValue(
      new BadRequestException(
        `Export exceeds ${MAX_EXPORT_ROWS} rows; narrow the from/to window or filter by project.`,
      ),
    );
    const res = await request(app.getHttpServer()).get('/time-reports/export.csv').expect(400);
    expect(res.headers['content-disposition']).toBeUndefined();
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body.message).toMatch(/Export exceeds 50000 rows/);
  });

  it('under-cap export is served as a text/csv attachment', async () => {
    service.exportCsv.mockResolvedValue('Date,User\n2026-12-01,Alice\n');
    const res = await request(app.getHttpServer()).get('/time-reports/export.csv').expect(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toBe('attachment; filename="time-entries.csv"');
    expect(res.text).toContain('Alice');
  });
});
