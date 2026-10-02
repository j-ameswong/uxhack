const express = require('express');
const crypto  = require('crypto');
const db      = require('../db');
const { submitLimiter } = require('../rateLimits');

const router = express.Router();

// Plausibility bounds for a submitted run. They mirror client rules and must
// never reject an honest run:
// - The run timer is 120s (client/src/hooks/useTimer.js); reaching 0 restarts the run.
// - Every character typed into a captured field costs 1s (useSnakeGame.js handleCharTyped),
//   and all four fields are re-typed within the final timer window.
// - Name and Email must match what's submitted; Password needs >= 8 chars
//   (PASSWORD_RULES in InputOverlay.jsx); Verify Password must equal the trimmed
//   password, which is >= 4 chars (uppercase + digits summing to 25).
const RUN_TIME_LIMIT_MS        = 120_000;
const CHAR_PENALTY_MS          = 1_000;
const MIN_PASSWORD_KEYSTROKES  = 8 + 4;

const charCount = (value) => [...value].length; // code points, as the client counts them

function minPlausibleTimeMs(name, email) {
  return (charCount(name) + charCount(email) + MIN_PASSWORD_KEYSTROKES) * CHAR_PENALTY_MS;
}

// Input limits. NAME_MAX_CHARS matches the maxLength on the client's name inputs.
const NAME_MAX_CHARS  = 20;
const EMAIL_MAX_CHARS = 254;
const MAX_DEATHS      = 100_000;
const HEX_COLOR       = /^#[0-9a-f]{6}$/i;
const EMAIL_FORMAT    = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Names are cleaned rather than rejected, so a pasted tab or RTL mark can't
// throw away an honest run at submit time:
// - tabs/line breaks become spaces
// - invisible and format characters are removed: controls, bidi overrides
//   (which can flip neighbouring leaderboard text), zero-width spaces, private-use,
//   lone surrogates. ZWNJ/ZWJ stay, as emoji sequences and some scripts need them.
// A name that's then empty, too long, or made only of blank-rendering glyphs is rejected.
const NAME_WHITESPACE   = /[\t\n\v\f\r\u0085\u2028\u2029]/g;
const NAME_INVISIBLE    = /(?![\u200C\u200D])[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]/gu;
const BLANK_GLYPHS      = /[\u115F\u1160\u2800\u3164\uFFA0]/g;
const VISIBLE_CHAR      = /[\p{L}\p{N}\p{P}\p{S}]/u;

/** Returns the cleaned name, or null if it isn't an acceptable display name. */
function cleanName(value) {
  if (typeof value !== 'string') return null;
  const name = value.replace(NAME_WHITESPACE, ' ').replace(NAME_INVISIBLE, '').trim();
  if (charCount(name) > NAME_MAX_CHARS || !VISIBLE_CHAR.test(name.replace(BLANK_GLYPHS, ''))) return null;
  return name;
}

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

// PATCH routes require the edit token issued by POST /api/submit, sent as
// `Authorization: Bearer <token>`. Only its SHA-256 hash is stored.
function requireEditToken(req, res, next) {
  const match = /^Bearer (\S+)$/i.exec(req.get('authorization') || '');
  if (!match) {
    return res.status(401).json({ error: 'edit token required' });
  }

  const row = db.prepare('SELECT edit_token_hash FROM submissions WHERE id = ?').get(req.params.id);
  if (!row) {
    return res.status(404).json({ error: 'submission not found' });
  }

  const expected = row.edit_token_hash && Buffer.from(row.edit_token_hash, 'hex');
  const actual   = Buffer.from(sha256(match[1]), 'hex');
  if (!expected || expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    return res.status(403).json({ error: 'invalid edit token' });
  }
  next();
}

// POST /api/submit
router.post('/', submitLimiter, (req, res) => {
  const { timeMs, deaths } = req.body ?? {};
  const name  = cleanName(req.body?.name);
  const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';

  // Validate
  if (!name) {
    return res.status(400).json({ error: `name must be 1-${NAME_MAX_CHARS} characters` });
  }
  if (email.length > EMAIL_MAX_CHARS || !EMAIL_FORMAT.test(email)) {
    return res.status(400).json({ error: 'valid email is required' });
  }
  if (!Number.isFinite(timeMs) || timeMs < 0) {
    return res.status(400).json({ error: 'timeMs must be a non-negative number' });
  }
  if (!Number.isInteger(deaths) || deaths < 0 || deaths > MAX_DEATHS) {
    return res.status(400).json({ error: `deaths must be an integer from 0 to ${MAX_DEATHS}` });
  }

  if (timeMs > RUN_TIME_LIMIT_MS || timeMs < minPlausibleTimeMs(name, email)) {
    return res.status(400).json({ error: 'implausible timeMs' });
  }

  const emailHash  = sha256(email.toLowerCase());
  const intTimeMs  = Math.round(timeMs);
  const editToken  = crypto.randomBytes(32).toString('base64url');

  const { lastInsertRowid: id } = db
    .prepare('INSERT INTO submissions (name, email_hash, time_ms, deaths, edit_token_hash) VALUES (?, ?, ?, ?, ?)')
    .run(name, emailHash, intTimeMs, deaths, sha256(editToken));

  // Rank = count of rows that strictly beat this submission + 1
  const { count } = db
    .prepare('SELECT COUNT(*) AS count FROM submissions WHERE time_ms < ? OR (time_ms = ? AND deaths < ?)')
    .get(intTimeMs, intTimeMs, deaths);

  return res.status(201).json({ rank: count + 1, id, editToken });
});

// PATCH /api/submit/:id/name — update display name (one-time only)
router.patch('/:id/name', requireEditToken, (req, res) => {
  const name = cleanName(req.body?.name);
  const { id } = req.params;

  if (!name) {
    return res.status(400).json({ error: `name must be 1-${NAME_MAX_CHARS} characters` });
  }

  const row = db.prepare('SELECT name_changed FROM submissions WHERE id = ?').get(id);
  if (!row) {
    return res.status(404).json({ error: 'submission not found' });
  }
  if (row.name_changed) {
    return res.status(403).json({ error: 'name can only be changed once' });
  }

  db.prepare('UPDATE submissions SET name = ?, name_changed = 1 WHERE id = ?').run(name, id);
  return res.json({ ok: true });
});

// PATCH /api/submit/:id/frame-color — update frame color(s)
router.patch('/:id/frame-color', requireEditToken, (req, res) => {
  const { frameColor, frameColor2 = null } = req.body ?? {};
  const { id } = req.params;

  if (typeof frameColor !== 'string' || !HEX_COLOR.test(frameColor)) {
    return res.status(400).json({ error: 'frameColor must be a #rrggbb hex colour' });
  }
  if (frameColor2 !== null && (typeof frameColor2 !== 'string' || !HEX_COLOR.test(frameColor2))) {
    return res.status(400).json({ error: 'frameColor2 must be a #rrggbb hex colour' });
  }

  const result = db
    .prepare('UPDATE submissions SET frame_color = ?, frame_color_2 = ? WHERE id = ?')
    .run(frameColor.toLowerCase(), frameColor2?.toLowerCase() ?? null, id);
  if (result.changes === 0) {
    return res.status(404).json({ error: 'submission not found' });
  }
  return res.json({ ok: true });
});

module.exports = router;
