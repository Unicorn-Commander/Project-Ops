// Runtime stub for next/navigation (test kit, see register.mjs): a router
// that records pushes without a Next.js runtime.
export const routerPushes: string[] = [];

export function useRouter() {
  return {
    push: (href: string) => routerPushes.push(href),
    replace: (href: string) => routerPushes.push(href),
    back: () => {},
    forward: () => {},
    refresh: () => {},
    prefetch: () => {},
  };
}

export function usePathname() {
  return "/dashboard";
}

export function useSearchParams() {
  return new URLSearchParams();
}

export function useParams() {
  return {};
}

export function redirect() {}

export function notFound() {}
