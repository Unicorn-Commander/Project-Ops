# Project-Ops, 24 November 2026: sign-in limits and the client address

For operators.

## Which address counts as the caller

Rate limits for signed-out requests and the sign-in attempt limit now use the
last `X-Forwarded-For` address that is not one of your own proxies
(`TRUSTED_PROXY_CIDRS`). Before, they used the first address, which the caller
can choose.

`CF-Connecting-IP` is no longer used by default. If Cloudflare is the only way
in to your deployment and it overwrites that header, set
`TRUST_CF_CONNECTING_IP=true` to use it again.

If your proxy chain has more than one hop, list every proxy in
`TRUSTED_PROXY_CIDRS`, or callers behind it share one limit.
