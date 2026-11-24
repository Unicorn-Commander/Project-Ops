/**
 * PO-IMG-1: next/image config. Every next/image src in the app is a local
 * static file under /public, so NO remote host is allowed. A wildcard
 * remotePatterns entry made /_next/image an open proxy (SSRF). To add a remote
 * image host later, list the exact hostname here (https, pinned pathname),
 * never '**', '*.', an IP literal, localhost or an internal docker name.
 */
export const imagesConfig = {
  remotePatterns: [] as {
    protocol: "https";
    hostname: string;
    port?: string;
    pathname?: string;
  }[],
};
