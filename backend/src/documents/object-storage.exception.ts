import { ServiceUnavailableException } from '@nestjs/common';

/**
 * A request needs object storage but this deployment does not configure one.
 * Mapped to a 503 whose body carries the STABLE `code` plus a plain sentence
 * (PO-SEAT-3): a missing optional integration is a refusal the client can
 * recognize, not a generic 500.
 *
 * The super call passes a `{ code, message }` object: Nest renders it
 * verbatim into the JSON body, so both the stable code and the sentence are
 * what the UI sees. `code` is part of the response contract.
 */
export class ObjectStorageNotConfiguredException extends ServiceUnavailableException {
  static readonly CODE = 'OBJECT_STORAGE_NOT_CONFIGURED';
  static readonly MESSAGE = 'Document storage is not configured on this instance.';

  readonly code: string = ObjectStorageNotConfiguredException.CODE;

  constructor(message?: string) {
    super({
      code: ObjectStorageNotConfiguredException.CODE,
      message: message ?? ObjectStorageNotConfiguredException.MESSAGE,
    });
  }
}
