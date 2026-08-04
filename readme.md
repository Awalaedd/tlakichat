# تلاقي (Talaqi) — Real random-chat matching site

A **working** full-stack app: real accounts, real sessions, and real real-time
matchmaking between two actual browser users over Socket.IO. This is text-chat
only (no video/webcam) — see "About video chat" below for why.

Tested end-to-end while building this: registration/login/validation, two
live sockets actually getting matched and exchanging messages, "skip" moving
a user back into the queue, report → auto-suspend after 3 reports, and
block → the two users are never matched again.

## Run it locally

```bash
npm install
cp .env.example .env
# put a real random value in SESSION_SECRET inside .env, e.g.:
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
npm start
```

Open http://localhost:3000 — register two different accounts in two
separate browser profiles (or one normal + one incognito window) and you'll
get matched with each other for real.

## What's actually implemented

- **Accounts**: bcrypt-hashed passwords, SQLite storage (`better-sqlite3`),
  username validation, minimum password length.
- **Sessions**: `express-session` with an httpOnly, sameSite cookie, backed
  by SQLite (survives server restarts). Marked `secure` automatically in
  production so it's HTTPS-only.
- **Matchmaking**: a real in-memory waiting queue. When two users hit "find"
  they're paired into a private Socket.IO room and messages are relayed only
  between that pair. "Skip" leaves the room and re-queues you.
- **Report & auto-suspend**: reporting a user increments their report count;
  3 reports auto-bans the account and force-disconnects any active session.
- **Block**: blocked pairs are excluded from the matcher so you'll never be
  paired with that person again.
- **Rate limiting**: login/register limited to 20 attempts / 15 min per IP;
  chat messages capped at 8 per 5 seconds per socket to blunt spam/flooding.
- **Security headers**: `helmet` sets a Content-Security-Policy, HSTS,
  `X-Frame-Options`, `X-Content-Type-Options`, etc.
- **No chat logging**: messages are relayed directly between the two sockets
  and never written to disk. Only account data and report metadata persist.

## Deploying it for real (what you still need to do)

Running `npm start` on your laptop is not a public website. To actually put
this in front of real strangers on the internet, you need to handle the
parts that are genuinely your responsibility as the operator, not something
I can wire up from here:

1. **HTTPS/WSS in front of it.** Put this behind a reverse proxy (Caddy,
   nginx, or a platform like Render/Railway/Fly.io) that terminates TLS.
   Set `NODE_ENV=production` so cookies require HTTPS. Without this, session
   cookies and messages travel in plaintext.
2. **A real content-moderation pipeline.** The keyword/rate-limit stuff here
   is a floor, not a moderation system. Any platform that pairs strangers —
   especially one framed as dating — needs a way to detect and act on abuse
   patterns (spam bots, harassment, coercion, csam-adjacent content) beyond
   what a hobby project can self-police. That typically means a dedicated
   trust & safety process, not just code.
3. **Age assurance beyond a checkbox.** Self-attestation ("I confirm I'm
   18+") is what's implemented here, and it is not real age verification —
   anyone can check a box. If this is going to run publicly, you should look
   into an actual age-verification provider before launch. This is the
   single biggest gap between "runs on my machine" and "safe to put in front
   of the public," and it's the one I'd push you hardest not to skip.
4. **Legal/compliance review.** A dating platform that collects accounts and
   pairs strangers touches data-protection law (e.g. GDPR-style rules) and,
   in some jurisdictions, specific rules for dating or adult-adjacent
   services. Worth a real legal read before you take real signups.
5. **Scaling beyond one process.** The waiting queue and socket maps are
   in-memory in a single Node process. Fine for testing/small scale; for
   multiple servers you'd move the queue and session store to Redis and use
   the Socket.IO Redis adapter.

## About video chat

The original Omegle was mostly known for *random video* chat, and that's
deliberately not included here. Unmoderated random video pairing between
strangers is a much higher-risk feature than text (there's no way to review
content before it's seen, and it's the single biggest reason Omegle-style
sites became a magnet for exploitative behavior, including against minors).
If you still want it after reading the point above about age assurance, it's
addable (WebRTC + a STUN/TURN server), but I'd treat it as a separate,
much more carefully-guarded decision rather than a default feature.

## Project structure

```
server.js          Express + Socket.IO backend (auth, matchmaking, safety)
public/index.html  Landing page, auth modal, chat UI
public/style.css    Styling
public/app.js       Frontend logic (auth calls + Socket.IO client)
data/               SQLite files (created automatically, gitignored)
```
