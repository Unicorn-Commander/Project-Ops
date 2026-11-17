import { HttpException } from '@nestjs/common';

/**
 * RFC 9457 problem document. `type` uses example.com because this repo's
 * fixtures stay on fictional hosts. The global exception filter emits these
 * as `application/problem+json`.
 */
export interface ProblemDocument {
  type: string;
  title: string;
  status: number;
  detail: string;
  [key: string]: unknown;
}

export class ProblemDocumentException extends HttpException {
  constructor(document: ProblemDocument) {
    super(document, document.status);
  }
}

export function unauthorizedProblem(detail: string): ProblemDocumentException {
  return new ProblemDocumentException({
    type: 'https://example.com/problems/unauthorized',
    title: 'Unauthorized',
    status: 401,
    detail,
  });
}

/** Stable machine codes the frontend keys its full-page notice on. */
export type WorkspaceLockCode = 'workspace_suspended' | 'workspace_archived';

/**
 * A suspended workspace answers 403 `workspace_suspended`. An archived or
 * deleting one answers 403 `workspace_archived` (the notice says it is closed).
 * Every workspace-scoped request is refused, reads included.
 */
export function workspaceUnavailableProblem(
  workspaceId: string,
  status: string,
): ProblemDocumentException {
  const suspended = status === 'suspended';
  const code: WorkspaceLockCode = suspended ? 'workspace_suspended' : 'workspace_archived';
  return new ProblemDocumentException({
    type: `https://example.com/problems/${code.replace(/_/g, '-')}`,
    title: suspended ? 'Workspace is suspended' : 'Workspace has been closed',
    status: 403,
    detail: suspended
      ? `Workspace ${workspaceId} is suspended. Contact your workspace owner or support.`
      : `Workspace ${workspaceId} has been closed.`,
    code,
    workspace_id: workspaceId,
    workspace_status: status,
  });
}

export function conflictProblem(detail: string): ProblemDocumentException {
  return new ProblemDocumentException({
    type: 'https://example.com/problems/conflict',
    title: 'Conflict',
    status: 409,
    detail,
  });
}
