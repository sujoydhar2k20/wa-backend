const LOCAL_PORTS = [3000, 3003, 3004, 5000, 5001];
const DEFAULT_ALLOWED_ORIGINS = [
  'https://chat.biswakarmagold.com',
  'https://cdn.biswakarmagold.com',
  ...LOCAL_PORTS.flatMap(port => [
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
  ]),
];

function normalizeOrigin(value) {
  const origin = String(value || '').trim();
  if (!origin) return '';

  try {
    return new URL(origin).origin;
  } catch (_) {
    return origin.replace(/\/+$/, '');
  }
}

const allowedOrigins = new Set([
  ...DEFAULT_ALLOWED_ORIGINS,
  ...String(process.env.CORS_ORIGIN || '').split(','),
].map(normalizeOrigin).filter(Boolean));

function isOriginAllowed(origin) {
  if (!origin) return true;
  return allowedOrigins.has('*') || allowedOrigins.has(normalizeOrigin(origin));
}

function corsOrigin(origin, callback) {
  if (isOriginAllowed(origin)) return callback(null, true);

  const error = new Error('Not allowed by CORS');
  error.status = 403;
  callback(error);
}

module.exports = { DEFAULT_ALLOWED_ORIGINS, corsOrigin, isOriginAllowed };
