import 'reflect-metadata';

/**
 * PO-CDX30-A1: names the resource a REST controller (or a single handler)
 * belongs to, so a PAT can only call routes for the resources it holds a
 * scope on. Read by `assertPatMayCall` via Reflector under `PAT_RESOURCE_KEY`.
 *
 * Uses `Reflect.defineMetadata` directly because the ESM ts-jest build of
 * @nestjs/common's `SetMetadata` factory drops the property-key argument,
 * which would make handler-level scopes unreadable. For a handler the
 * Reflector's target is the prototype, so the method form
 * `Reflect.getMetadata(key, prototype)` is what resolves: the method form of
 * `defineMetadata` on the prototype throws (reflect-metadata provider lookup),
 * so a handler-level scope is stored via the constructor form
 * `Reflect.defineMetadata(key, value, Constructor, 'method')`, which the
 * Reflector's constructor-form read still finds, and `Reflect.getMetadata`
 * (prototype, key) walks the prototype chain and finds it.
 */
export const PAT_RESOURCE_KEY = 'patResource';

export const PatScope =
  (resource: string) =>
  (target: object, propertyKey?: string | symbol, descriptor?: PropertyDescriptor): any => {
    if (propertyKey === undefined) {
      Reflect.defineMetadata(PAT_RESOURCE_KEY, resource, target);
      return target;
    }
    const owner = typeof target === 'function' ? target : target.constructor;
    Reflect.defineMetadata(PAT_RESOURCE_KEY, resource, owner, propertyKey);
    return descriptor;
  };

/**
 * PO-CDX30-A1 fix (CI send-back): marks a route whose PAT-authenticated calls
 * must NOT be mapped to a scope resource, i.e. the deny-unmapped refusal in
 * `assertPatMayCall` does not apply to it. Read via Reflector under
 * `PAT_EXEMPT_KEY`.
 *
 * The deny-unmapped rule exists so a PAT cannot reach a route for a resource
 * with no scope in `PAT_AVAILABLE_SCOPES` (billing, members, admin, ...). A
 * route that has no mapped resource yet is a legitimate PAT surface does not
 * fit that rule: it carries no workspace data of a named resource, and its
 * own guard chain (membership, roles, service token) is the authorization.
 * `@PatScopeExempt()` opts such a route out; `assertPatMayCall` skips the
 * resource check for it (a PAT is still authenticated and workspace-scoped
 * exactly as for a mapped route).
 *
 * A plain method decorator (no factory), stored with the same constructor
 * form `Reflect.defineMetadata(key, value, target, propertyKey)` as
 * @nestjs/common's `SetMetadata` method form; the production Reflector
 * (which reads the method form of `Reflect.getMetadata`) finds it through
 * the prototype chain.
 */
export const PAT_EXEMPT_KEY = 'patExempt';

export const PatScopeExempt = (
  target: object,
  propertyKey: string | symbol,
  descriptor?: PropertyDescriptor,
): any => {
  if (propertyKey === undefined) {
    Reflect.defineMetadata(PAT_EXEMPT_KEY, true, target);
    return target;
  }
  const owner = typeof target === 'function' ? target : target.constructor;
  Reflect.defineMetadata(PAT_EXEMPT_KEY, true, owner, propertyKey);
  return descriptor;
};
