// Runtime stub for the axios instance @/lib/api (test kit, see
// register.mjs). Tests set `apiStub.handler` to decide every call's fate
// and read `apiStub.calls` to see what the component actually requested -
// no network is ever attempted.
type ApiResult = { data: unknown; total?: number };
type Handler = (
  method: string,
  url: string,
  data?: unknown,
) => ApiResult | Promise<ApiResult>;

export interface ApiCall {
  method: string;
  url: string;
  data?: unknown;
}

export const apiStub = {
  calls: [] as ApiCall[],
  handler: null as Handler | null,
  reset() {
    apiStub.calls = [];
    apiStub.handler = null;
  },
  async request(method: string, url: string, data?: unknown): Promise<ApiResult> {
    apiStub.calls.push({ method, url, data });
    if (apiStub.handler) return apiStub.handler(method, url, data);
    return { data: [] };
  },
};

const api = {
  get: (url: string, _config?: unknown) => apiStub.request("GET", url),
  post: (url: string, data?: unknown, _config?: unknown) =>
    apiStub.request("POST", url, data),
  patch: (url: string, data?: unknown, _config?: unknown) =>
    apiStub.request("PATCH", url, data),
  put: (url: string, data?: unknown, _config?: unknown) =>
    apiStub.request("PUT", url, data),
  delete: (url: string, _config?: unknown) => apiStub.request("DELETE", url),
  interceptors: { request: { use: () => 0 }, response: { use: () => 0 } },
};

export { api };
export default api;
