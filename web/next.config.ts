import type { NextConfig } from "next";
import { apiUrl } from "./lib/api-url";

// The browser only talks to this Next.js server; /api/* is proxied to the Express API,
// so the session cookie is same-origin. Rewrites are fixed at build time, so rebuild after changing API_* in .env.

// Next buffers proxied request bodies and silently truncates them past this limit (default 10 MB).
// The upload form sends one file per request, so this covers the largest single file (a PDF or a ZIP).
// shortcut: Next holds a whole ZIP upload in memory while proxying it; fine for one user, route /api
// straight to the API (see README, "Moving to Ubuntu later") if uploads get bigger.
const maxUploadMb = Math.max(
  Number(process.env.MAX_UPLOAD_MB ?? 25),
  Number(process.env.MAX_ZIP_UPLOAD_MB ?? 500),
);

const nextConfig: NextConfig = {
  poweredByHeader: false,
  experimental: { proxyClientMaxBodySize: `${maxUploadMb + 1}mb` },
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${apiUrl}/api/:path*` }];
  },
};

export default nextConfig;
