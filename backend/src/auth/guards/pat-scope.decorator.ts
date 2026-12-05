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
