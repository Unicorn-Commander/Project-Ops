import type { MetadataRoute } from "next";
import { webAppManifest } from "@/lib/web-app-manifest";

// Served at /manifest.webmanifest; Next adds the <link rel="manifest"> tag.
export default function manifest(): MetadataRoute.Manifest {
  return { ...webAppManifest, icons: [...webAppManifest.icons] };
}
