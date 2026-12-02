import { equal, ok } from "node:assert/strict";
import { test } from "node:test";
import {
  AxiosError,
  AxiosHeaders,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from "axios";
import { logSafeError } from "./log-safe-error.ts";

// PO-LOGLEAK-1 (PO-LL-2): the shape of the leak is an axios error whose
// config.url is a presigned MinIO upload URL and whose config.headers carry
// the Bearer JWT (api.ts request interceptor). Neither may appear in the
// log-safe rendering.
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.fakesignature";
const PREIGNED =
  "https://minio.example.com/uploads/doc-1.pdf" +
  "?X-Amz-Credential=AKIA0000000000000000%2F20261201%2Fs3%2Faws4_request" +
  "&X-Amz-Signature=0a1b2c3d4e5f";

function axiosError(status?: number): AxiosError {
  const config = {
    url: PREIGNED,
    headers: new AxiosHeaders({ Authorization: `Bearer ${JWT}` }),
  } as InternalAxiosRequestConfig;
  const response: AxiosResponse | undefined = status
    ? { status, statusText: "", data: { secret: "body" }, headers: new AxiosHeaders(), config }
    : undefined;
  return new AxiosError(
    status ? `Request failed with status code ${status}` : "Network Error",
    "ERR_BAD_RESPONSE",
    config,
    {},
    response,
  );
}

test("PO-LL-2: an axios error renders message + HTTP status, never config or headers", () => {
  const line = logSafeError(axiosError(403));
  equal(line, "Request failed with status code 403 (HTTP 403)");
  ok(!line.includes(JWT));
  ok(!line.includes("AKIA0000000000000000"));
  ok(!line.includes("0a1b2c3d4e5f"));
  ok(!line.includes("minio.example.com"));
  ok(!line.includes("body"));
});

test("PO-LL-2: an axios error without a response renders the message only", () => {
  equal(logSafeError(axiosError()), "Network Error");
});

test("PO-LL-2: plain errors and strings keep their message", () => {
  equal(logSafeError(new Error("boom")), "boom");
  equal(logSafeError("plain string"), "plain string");
  equal(logSafeError(null), "null");
});
