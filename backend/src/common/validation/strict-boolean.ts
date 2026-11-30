import { Transform, type TransformFnParams } from 'class-transformer';

/**
 * Strict boolean for DTOs validated under the global ValidationPipe, which is
 * built with `transformOptions.enableImplicitConversion: true` (see
 * main.ts / common/http/validation-pipe-options.ts). With implicit conversion
 * ON, class-transformer coerces ANY non-empty string to boolean `true` before
 * `@IsBoolean` ever runs, so `enabled: 'not-a-bool'` silently became `true`
 * instead of a 400 (PO-VALPIPE-FU-1).
 *
 * `@Transform` runs AFTER that implicit conversion, but it is handed the raw
 * source object, so we read the untouched wire value from `obj[key]` and only
 * accept values that genuinely mean a boolean. Everything else is returned
 * unchanged so `@IsBoolean` rejects it with a 400.
 *
 * Default (JSON request BODY): a body must carry REAL booleans.
 *   - boolean true / false   -> kept as-is
 *   - anything else (string, number, ...) -> returned unchanged -> @IsBoolean 400
 *
 * `@StrictBoolean({ fromString: true })` (QUERY strings and multipart/form-data
 * fields, which always arrive as strings): additionally map the wire strings:
 *   - the strings 'true' / 'false' -> true / false
 *   - anything else                -> returned unchanged -> @IsBoolean 400
 *
 * Pair it with `@IsBoolean()` (and `@IsOptional()` where the field is optional).
 *
 *   // body DTO
 *   @StrictBoolean()
 *   @IsBoolean()
 *   enabled?: boolean;
 *
 *   // query / multipart DTO
 *   @StrictBoolean({ fromString: true })
 *   @IsBoolean()
 *   billable?: boolean;
 */
export function StrictBoolean(opts?: { fromString?: boolean }): PropertyDecorator {
  const fromString = opts?.fromString === true;
  const mapStrict = ({ obj, key }: TransformFnParams): unknown => {
    const raw = (obj as Record<string, unknown> | undefined)?.[key];
    if (raw === true || raw === false) return raw;
    if (fromString) {
      if (raw === 'true') return true;
      if (raw === 'false') return false;
    }
    return raw;
  };
  return Transform(mapStrict);
}
