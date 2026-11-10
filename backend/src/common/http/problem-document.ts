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

export function workspaceNotWritableProblem(
  workspaceId: string,
  status: string,
): ProblemDocumentException {
  return new ProblemDocumentException({
    type: 'https://example.com/problems/workspace-not-writable',
    title: 'Workspace is not writable',
    status: 403,
    detail: `Workspace ${workspaceId} is ${status}. Reads are allowed; writes are refused.`,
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
