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

const dev = process.env.NODE_ENV !== "production";
// Next.js inlines its bootstrap scripts, hence 'unsafe-inline' (no nonces); dev mode also needs eval.
// frame-src 'self' is the PDF viewer, which frames /api/documents/:id/file.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  `connect-src 'self'${dev ? " ws:" : ""}`,
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const nextConfig: NextConfig = {
  poweredByHeader: false,
  experimental: { proxyClientMaxBodySize: `${maxUploadMb + 1}mb` },
  async headers() {
    // Pages only: /api/* responses carry the API's own headers (its PDFs must be frameable by this site).
    return [
      {
        source: "/:path((?!api/).*)",
        headers: [
          { key: "Content-Security-Policy", value: csp },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          ...(dev ? [] : [{ key: "Strict-Transport-Security", value: "max-age=31536000" }]),
        ],
      },
    ];
  },
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${apiUrl}/api/:path*` }];
  },
};

export default nextConfig;
