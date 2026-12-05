import 'reflect-metadata';

/**
 * PO-CDX30-A1: names the resource a REST controller (or a single handler)
 * belongs to, so a PAT can only call routes for the resources it holds a
 * scope on. Read by `assertPatMayCall` via Reflector under `PAT_RESOURCE_KEY`.
 *
 * Uses `Reflect.defineMetadata` directly because the ESM ts-jest build of
 * @nestjs/common's `SetMetadata` factory drops the property-key argument,
 * which would make handler-level scopes unreadable.
 */
export const PAT_RESOURCE_KEY = 'patResource';

export const PatScope =
  (resource: string) =>
  (target: object, propertyKey?: string | symbol): void => {
    if (propertyKey === undefined) {
      Reflect.defineMetadata(PAT_RESOURCE_KEY, resource, target);
    } else {
      Reflect.defineMetadata(PAT_RESOURCE_KEY, resource, target, propertyKey);
    }
  };
