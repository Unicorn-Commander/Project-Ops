import { Request, Response } from 'express';
import { isMcpRequest } from './mcp-auth-header';

/**
 * MCP-401-TOKEN-HINT-1: every 401 body this app's MCP endpoint returns carries
 * one more line telling a new customer's AI client where a token comes from.
 * Status, headers (including any WWW-Authenticate / resource_metadata challenge)
 * and every existing body field stay exactly as they are; the hint is added as
 * one extra JSON field, so existing clients keep parsing what they parsed.
 */
export const MCP_TOKEN_HINT =
  "Create a token in Project-Ops > Settings > API tokens, or sign in through your AI client's connector.";

/**
 * Express middleware mounted on the MCP path (main.ts). It only rewrites the
 * JSON body of responses that ALREADY carry status 401; anything else passes
 * through untouched.
 */
export function createMcpTokenHintMiddleware() {
  return (request: Request, response: Response, next: () => void): void => {
    if (!isMcpRequest(request)) {
      next();
      return;
    }

    const originalJson = response.json.bind(response);
    (response as any).json = (body?: unknown) => {
      if (
        response.statusCode === 401 &&
        body !== null &&
        typeof body === 'object' &&
        !Array.isArray(body) &&
        (body as Record<string, unknown>).hint === undefined
      ) {
        return originalJson({ ...(body as Record<string, unknown>), hint: MCP_TOKEN_HINT });
      }
      return originalJson(body);
    };

    next();
  };
}
