// What a phone or desktop browser needs to offer "Install" / "Add to Home
// Screen" and open Project-Ops in its own window. No service worker on
// purpose: install does not need one, and nothing here caches pages.
export const WEB_APP_ICONS = [
  { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
  { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
] as const;

export const webAppManifest = {
  name: "Project-Ops",
  short_name: "Project-Ops",
  description: "Projects, tasks, people and agents in one place.",
  id: "/",
  start_url: "/dashboard",
  scope: "/",
  display: "standalone",
  background_color: "#f5f7fb",
  theme_color: "#f5f7fb",
  icons: [...WEB_APP_ICONS],
} as const;
