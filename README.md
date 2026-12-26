# IRIS-OS

Advanced cloud-native AI assistant with **eyes, ears, brain, hands, and legs**.

## What's inside

| File | Purpose |
|------|---------|
| `IRIS.tsx` | React + Tailwind front-end: chat with Groq, Web Speech (STT/TTS), OSINT tools panel, animated avatar, white-on-dark UI |
| `server.ts` | Hardened Fastify backend: Supabase JWT auth, rate limiting, SSRF-safe fetches, allow-listed OSINT binaries, audit logging, BullMQ job queue, Groq chat + Whisper STT |

## Quick start

```bash
# 1. Backend
npm install
# Set env vars (GROQ_API_KEY, DATABASE_URL, REDIS_URL, SUPABASE_URL, etc.)
npx tsx server.ts

# 2. Frontend
# Copy IRIS.tsx into a Vite + React + Tailwind project
npm run dev
```

## Security features

- Helmet + strict CORS whitelist + CSP
- Supabase JWT auth on every `/api` route (except `/api/health`)
- Zod validation on all inputs
- Rate limiting (120 req/min per user)
- Safe subprocess execution (`execFile`, no shell, allow-list, timeout)
- SSRF-safe outgoing fetch (private-IP blocking)
- Audit log for every tool execution
- Pino logging with secret redaction
- Secrets only from env

## OSINT tools

Real, free endpoints: crt.sh, Wayback Machine, IP geolocation, DNS lookup, Sherlock, Holehe, Subfinder, WHOIS and more.

> Nobody mocks data here. If a source is unavailable, the app says so.
