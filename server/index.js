console.log('Starting server...');
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const { apiLimiter } = require("./rateLimits");

const submissionsRouter = require("./routes/submissions");
const leaderboardRouter = require("./routes/leaderboard");

const app = express();
const PORT = process.env.PORT || 3001;
// Loopback only — public traffic arrives via Tailscale Funnel
const HOST = process.env.HOST || '127.0.0.1';

// Tailscale Funnel proxies from loopback and sets X-Forwarded-For to the visitor's IP
app.set('trust proxy', 'loopback');

app.use(helmet());
app.use(cors({
  origin: process.env.CLIENT_URL || 'http://localhost:5173',
}));
// After cors (preflights aren't counted; 429s stay readable cross-origin), before body parsing
app.use("/api", apiLimiter);
app.use(express.json());

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.use("/api/submit", submissionsRouter);
app.use("/api/leaderboard", leaderboardRouter);

app.use((_req, res) => {
  res.status(404).json({ error: 'not found' });
});

// Last-resort error handler: always JSON, never a stack trace or file paths.
// Client errors (e.g. malformed JSON from body-parser) keep their status and safe message.
app.use((err, _req, res, next) => {
  if (res.headersSent) return next(err);
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500) console.error(err);
  const message = status >= 500 ? 'internal server error' : err.expose ? err.message : 'bad request';
  res.status(status).json({ error: message });
});

app.listen(PORT, HOST, () => {
  console.log(`Server running on http://${HOST}:${PORT}`);
});
