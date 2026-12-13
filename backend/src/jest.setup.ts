import { jest as jestObject } from '@jest/globals';

Object.defineProperty(globalThis, 'jest', {
  configurable: true,
  value: jestObject,
});

// PO-SSRF-1: the SSRF guard opens loopback targets only on this explicit flag
// (never on NODE_ENV). Test suites that need loopback (local http servers,
// fake DNS) run with it set; suites asserting the closed default delete it
// for their own case and restore it after.
process.env.PO_ALLOW_LOOPBACK_TARGETS = '1';
