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
 * source object, so we read the untouched wire value from `obj[key]` and map
 * only the values that genuinely mean a boolean:
 *   - boolean true / false            -> kept as-is
 *   - the strings 'true' / 'false'    -> true / false (query strings work)
 *   - anything else                   -> returned unchanged so @IsBoolean
 *                                        rejects it with a 400
 *
 * Pair it with `@IsBoolean()` (and `@IsOptional()` where the field is optional).
 *
 *   @StrictBoolean()
 *   @IsBoolean()
 *   @IsOptional()
 *   enabled?: boolean;
 */
export function StrictBoolean(): PropertyDecorator {
  const mapStrict = ({ obj, key }: TransformFnParams): unknown => {
    const raw = (obj as Record<string, unknown> | undefined)?.[key];
    if (raw === true || raw === false) return raw;
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return raw;
  };
  return Transform(mapStrict);
}
