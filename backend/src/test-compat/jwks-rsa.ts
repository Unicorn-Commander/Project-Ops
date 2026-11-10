export type SigningKey = { getPublicKey: () => string };

export type JwksClient = {
  getSigningKey: (kid: string, callback: (error: Error | null, key?: SigningKey) => void) => void;
};

let publicKey = '';
const keysByUri = new Map<string, Map<string, string>>();

export function setJwksPublicKey(value: string): void {
  publicKey = value;
}

export function setJwksKeyForUri(uri: string, kid: string, key: string): void {
  if (!keysByUri.has(uri)) keysByUri.set(uri, new Map());
  keysByUri.get(uri)!.set(kid, key);
}

export function clearJwksKeysForUri(): void {
  keysByUri.clear();
}

export default function jwksClient(options: { jwksUri: string }): JwksClient {
  return {
    getSigningKey: (kid, callback) => {
      const uriKeys = keysByUri.get(options.jwksUri);
      const key = uriKeys ? uriKeys.get(kid) : publicKey;
      if (!key) {
        callback(new Error('test JWKS public key is not configured'));
        return;
      }
      callback(null, { getPublicKey: () => key });
    },
  };
}
