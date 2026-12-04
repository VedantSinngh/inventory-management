/**
 * CORS allow-list built from environment variables, shared by Express and Socket.io.
 *
 * CORS_ORIGIN            comma-separated exact origins, e.g.
 *                        "https://my-app.vercel.app,http://localhost:5173"
 * SOCKET_IO_CORS_ORIGIN  extra origins for Socket.io (merged with CORS_ORIGIN)
 * CORS_ORIGIN_REGEX      optional regex for preview deployments, e.g.
 *                        "^https://my-app-[a-z0-9-]+\.vercel\.app$"
 */
const splitList = (value) =>
  (value || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);

export const getAllowedOrigins = () => [
  ...new Set([...splitList(process.env.CORS_ORIGIN), ...splitList(process.env.SOCKET_IO_CORS_ORIGIN)])
];

const getOriginPattern = () => {
  const raw = process.env.CORS_ORIGIN_REGEX;
  if (!raw) return null;
  try {
    return new RegExp(raw);
  } catch {
    console.warn(`⚠️  Ignoring invalid CORS_ORIGIN_REGEX: ${raw}`);
    return null;
  }
};

export const buildOriginChecker = () => {
  const allowed = getAllowedOrigins();
  const pattern = getOriginPattern();
  return (origin, callback) => {
    // Non-browser clients (curl, health checks, server-to-server) send no Origin header.
    if (!origin) return callback(null, true);
    const ok = allowed.includes(origin) || (pattern !== null && pattern.test(origin));
    // Disallowed origins simply get no CORS headers (browser blocks them) instead of a 500.
    return callback(null, ok);
  };
};
