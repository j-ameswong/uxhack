const { rateLimit } = require('express-rate-limit');

// Per-IP limits, kept generous because a whole venue can share one NAT'd IP.
// req.ip is the visitor's address: Tailscale Funnel overwrites X-Forwarded-For
// with the real client IP, and index.js trusts it only from loopback.
function limiter({ windowMs, limit, ...extraOptions }) {
  return rateLimit({
    windowMs,
    limit,
    ...extraOptions,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (req, res, _next, options) => {
      console.warn(`rate limited ${req.ip} ${req.method} ${req.originalUrl}`);
      res.status(options.statusCode).json({ error: 'too many requests, slow down' });
    },
  });
}

// Every /api route
const apiLimiter = limiter({ windowMs: 60_000, limit: 120 });

// POST /api/submit — counts only accepted runs (rejected/implausible ones don't
// use up a shared venue IP's allowance). Honest runs take ~25s+ each, so 60 per
// 10 min covers a busy demo table while still capping how fast fakes can be inserted.
const submitLimiter = limiter({ windowMs: 10 * 60_000, limit: 60, skipFailedRequests: true });

module.exports = { apiLimiter, submitLimiter };
