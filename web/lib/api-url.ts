// Where the Next.js server reaches the Express API. Shared by next.config.ts (rewrites) and server components.
export const apiUrl =
  process.env.API_URL ??
  `http://${process.env.API_HOST ?? "127.0.0.1"}:${process.env.API_PORT ?? "4000"}`;
