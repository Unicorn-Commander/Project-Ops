import { SetMetadata } from '@nestjs/common';

/**
 * PO-CDX30-A1: names the resource a REST controller (or a single handler)
 * belongs to, so a PAT can only call routes for the resources it holds a
 * scope on (read:<resource> / write:<resource> in PAT_AVAILABLE_SCOPES).
 * JwtAuthGuard reads it through the Nest Reflector, handler first, then
 * controller, so a handler-level @PatScope overrides the controller's.
 *
 * Plain SetMetadata: on a class it is stored on the constructor, on a method
 * on the handler function, which is exactly where Reflector.getAllAndOverride
 * looks. A route with no @PatScope is refused to every PAT (deny unmapped).
 */
export const PAT_RESOURCE_KEY = 'patResource';

export const PatScope = (resource: string) => SetMetadata(PAT_RESOURCE_KEY, resource);
