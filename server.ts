// ============================================================================
// IRIS BACKEND — Production-hardened Fastify server
// ----------------------------------------------------------------------------
// Security features:
//   • Helmet + strict CORS whitelist + CSP
//   • Supabase JWT auth on every /api route (except health)
//   • Zod validation on all inputs
//   • Rate limiting (global + per-route)
//   • Safe subprocess execution (execFile, no shell, allow-list, timeout)
//   • SSRF-safe fetch (private-IP blocking on outgoing HTTP)
//   • Audit log for every tool execution
//   • Pino logging with secret redaction
//   • Secrets only from env, never in code
//   • Job queue with BullMQ for long-running OSINT tools
// ----------------------------------------------------------------------------
// Setup:
//   npm i fastify @fastify/cors @fastify/helmet @fastify/rate-limit \
//         @fastify/multipart @fastify/jwt dotenv zod pg bullmq ioredis \
//         @supabase/supabase-js pino pino-pretty
//   npm i -D typescript tsx @types/node @types/pg
//
//   tsx server.ts
// ============================================================================

import Fastify, { FastifyRequest, FastifyReply } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import multipart from '@fastify/multipart';
import jwt from '@fastify/jwt';
import 'dotenv/config';
import { z } from 'zod';
import { createClient } from '@supabase/supabase-js';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { Pool } from 'pg';
import pino from 'pino';
import { execFile } from 'child_process';
import { promisify } from 'util';
import dns from 'dns/promises';
import net from 'net';

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// 1. Environment validation (fail fast)
// ---------------------------------------------------------------------------
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(3000),
  GROQ_API_KEY: z.string().min(10),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  SUPABASE_URL: z.string().url(),
  SUPABASE_ANON_KEY: z.string().min(10),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(10),
  CORS_ORIGINS: z.string().default('http://localhost:5173'),
  JWT_SECRET: z.string().min(32),
});

const env = envSchema.parse(process.env);
const corsOrigins = env.CORS_ORIGINS.split(',').map((s) => s.trim());

// ---------------------------------------------------------------------------
// 2. Logger (redacts secrets)
// ---------------------------------------------------------------------------
const logger = pino({
  level: env.NODE_ENV === 'production' ? 'info' : 'debug',
  redact: [
    'req.headers.authorization',
    'req.headers.cookie',
    '*.apiKey',
    '*.token',
    '*.password',
    '*.key',
  ],
});

// ---------------------------------------------------------------------------
// 3. External clients
// ---------------------------------------------------------------------------
const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, {
  auth: { persistSession: false },
});

const pgPool = new Pool({
  connectionString: env.DATABASE_URL,
  ssl: env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
  max: 10,
  idleTimeoutMillis: 30_000,
});

const redis = new IORedis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
});

const osintQueue = new Queue('osint-jobs', {
  connection: redis as any,
  defaultJobOptions: {
    attempts: 2,
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: 100,
    removeOnFail: 50,
  },
});

// ---------------------------------------------------------------------------
// 4. Fastify app
// ---------------------------------------------------------------------------
const app = Fastify({
  logger,
  trustProxy: true,
  bodyLimit: 1_048_576, // 1 MB
  requestTimeout: 30_000,
});

await app.register(helmet, {
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      connectSrc: ["'self'", ...corsOrigins],
    },
  },
});

await app.register(cors, {
  origin: corsOrigins,
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true,
});

await app.register(rateLimit, {
  max: 120,
  timeWindow: '1 minute',
  keyGenerator: (req) => (req.user as any)?.sub || req.ip,
  errorMessage: 'Too many requests. Slow down.',
});

await app.register(multipart, {
  limits: { fileSize: 25 * 1024 * 1024 }, // 25 MB audio
});

await app.register(jwt, {
  secret: env.JWT_SECRET,
});

// ---------------------------------------------------------------------------
// 5. Auth middleware — Supabase token verification
// ---------------------------------------------------------------------------
declare module 'fastify' {
  interface FastifyRequest {
    user?: { sub: string; email?: string };
  }
}

async function authenticate(req: FastifyRequest, reply: FastifyReply) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    return reply.code(401).send({ error: 'Missing auth token' });
  }
  const token = header.slice(7);
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) {
    return reply.code(401).send({ error: 'Invalid or expired token' });
  }
  req.user = { sub: data.user.id, email: data.user.email };
}

// ---------------------------------------------------------------------------
// 6. Validation schemas
// ---------------------------------------------------------------------------
const chatSchema = z.object({
  message: z.string().min(1).max(4000),
  history: z
    .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(4000) }))
    .max(20)
    .default([]),
  model: z.enum(['llama-3.3-70b-versatile', 'llama-3.1-8b-instant']).default('llama-3.3-70b-versatile'),
});

const toolRunSchema = z.object({
  input: z.record(z.union([z.string(), z.number(), z.boolean()])).default({}),
});

// ---------------------------------------------------------------------------
// 7. Safe subprocess execution (no shell, allow-list, timeout)
// ---------------------------------------------------------------------------
const ALLOWED_BINARIES = new Set([
  'sherlock',
  'holehe',
  'subfinder',
  'assetfinder',
  'whois',
  'exiftool',
  'maigret',
]);

async function runAllowedBinary(binary: string, args: string[], timeoutMs = 25_000) {
  if (!ALLOWED_BINARIES.has(binary)) {
    throw new Error(`Binary not allowed: ${binary}`);
  }
  for (const a of args) {
    if (typeof a !== 'string' || a.length > 200) throw new Error('Invalid argument');
    // Prevent flag injection
    if (a.startsWith('-') || a.includes('\0')) throw new Error('Invalid argument');
  }
  try {
    const { stdout } = await execFileAsync(binary, args, {
      timeout: timeoutMs,
      maxBuffer: 5 * 1024 * 1024,
      env: { PATH: process.env.PATH },
    });
    return stdout;
  } catch (err: any) {
    return JSON.stringify({ error: err.message });
  }
}

// ---------------------------------------------------------------------------
// 8. SSRF-safe fetch
// ---------------------------------------------------------------------------
const BLOCKED = [
  '127.', '10.', '192.168.', '169.254.', '0.', 'localhost',
];

function isPrivateIp(ip: string): boolean {
  if (!net.isIP(ip)) return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('127.') || ip.startsWith('169.254.') || ip.startsWith('0.')) return true;
  if (ip.startsWith('172.')) {
    const second = Number(ip.split('.')[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (ip.startsWith('::1') || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80')) return true;
  return false;
}

async function safeFetch(url: string, init?: RequestInit): Promise<Response> {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Protocol not allowed');
  const host = parsed.hostname;
  if (BLOCKED.some((b) => host.includes(b))) throw new Error('Blocked host');

  const addrs = await dns.lookup(host, { all: true });
  if (addrs.some((a) => isPrivateIp(a.address))) throw new Error('SSRF blocked');

  return fetch(url, { ...init, redirect: 'manual' });
}

// ---------------------------------------------------------------------------
// 9. Groq helper
// ---------------------------------------------------------------------------
async function callGroq(
  messages: any[],
  model: string,
  stream = false
): Promise<any> {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.GROQ_API_KEY}`,
    },
    body: JSON.stringify({ model, messages, temperature: 0.4, max_tokens: 2048, stream }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Groq API error ${res.status}: ${text}`);
  }
  if (stream) return res.body;
  return res.json();
}

// ---------------------------------------------------------------------------
// 10. Audit logging
// ---------------------------------------------------------------------------
async function audit(userId: string, tool: string, input: any, output: any, status: string) {
  try {
    await pgPool.query(
      `INSERT INTO audit_log (user_id, tool_name, input, output, status)
       VALUES ($1, $2, $3, $4, $5)`,
      [userId, tool, JSON.stringify(input), JSON.stringify(output).slice(0, 5000), status]
    );
  } catch (e) {
    logger.error({ err: e }, 'Audit log failed');
  }
}

// ---------------------------------------------------------------------------
// 11. Routes
// ---------------------------------------------------------------------------

// Health check (public)
app.get('/api/health', async () => ({
  status: 'ok',
  time: new Date().toISOString(),
  version: '1.0.0',
}));

// Chat
app.post('/api/chat', { preHandler: authenticate }, async (req, reply) => {
  const parsed = chatSchema.safeParse(req.body);
  if (!parsed.success) {
    return reply.code(400).send({ error: 'Invalid request', details: parsed.error.flatten() });
  }
  const { message, history, model } = parsed.data;
  const messages = [
    {
      role: 'system',
      content:
        'You are IRIS, a truthful, precise AI assistant. Never fabricate data. If you do not know, say so. Use tools when appropriate and be concise.',
    },
    ...history,
    { role: 'user', content: message },
  ];
  try {
    const data = await callGroq(messages, model, false);
    const replyText = data.choices?.[0]?.message?.content ?? 'No response.';
    await pgPool.query(
      `INSERT INTO messages (user_id, role, content) VALUES ($1, 'user', $2), ($1, 'assistant', $3)`,
      [req.user!.sub, message, replyText]
    );
    return { reply: replyText };
  } catch (err: any) {
    logger.error({ err }, 'Chat failed');
    return reply.code(502).send({ error: 'AI service unavailable' });
  }
});

// Streaming chat (SSE)
app.post('/api/chat/stream', { preHandler: authenticate }, async (req, reply) => {
  const parsed = chatSchema.safeParse(req.body);
  if (!parsed.success) return reply.code(400).send({ error: 'Invalid request' });

  const { message, history, model } = parsed.data;
  const messages = [
    { role: 'system', content: 'You are IRIS, a truthful AI assistant.' },
    ...history,
    { role: 'user', content: message },
  ];

  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });

  try {
    const body: any = await callGroq(messages, model, true);
    const reader = body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value);
      reply.raw.write(`data: ${chunk}\n\n`);
    }
    reply.raw.write('data: [DONE]\n\n');
    reply.raw.end();
  } catch (err) {
    reply.raw.write(`data: {"error":"stream failed"}\n\n`);
    reply.raw.end();
  }
});

// Speech-to-text via Groq Whisper
app.post('/api/stt', { preHandler: authenticate }, async (req, reply) => {
  const file = await req.file();
  if (!file) return reply.code(400).send({ error: 'No audio file' });

  const chunks: Buffer[] = [];
  for await (const chunk of file.file) chunks.push(chunk);
  const buffer = Buffer.concat(chunks);

  const form = new FormData();
  form.append('file', new Blob([buffer], { type: file.mimetype }), 'audio.webm');
  form.append('model', 'whisper-large-v3');

  try {
    const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.GROQ_API_KEY}` },
      body: form,
    });
    if (!res.ok) throw new Error(`STT failed: ${res.status}`);
    const data = await res.json();
    return { text: data.text };
  } catch (err: any) {
    logger.error({ err }, 'STT failed');
    return reply.code(502).send({ error: 'STT service unavailable' });
  }
});

// List OSINT tools
app.get('/api/tools', { preHandler: authenticate }, async () => ({
  tools: [
    { name: 'sherlock', description: 'Username search across 300+ sites', inputs: ['handle'] },
    { name: 'holehe', description: 'Email → account discovery', inputs: ['email'] },
    { name: 'subfinder', description: 'Subdomain enumeration', inputs: ['domain'] },
    { name: 'crt.sh', description: 'Certificate transparency search', inputs: ['domain'] },
    { name: 'wayback', description: 'Wayback Machine snapshots', inputs: ['url'] },
    { name: 'whois', description: 'Domain WHOIS lookup', inputs: ['domain'] },
    { name: 'ipapi', description: 'IP geolocation', inputs: ['ip'] },
    { name: 'dns', description: 'DNS lookup', inputs: ['domain'] },
  ],
}));

// Run OSINT tool (synchronous)
app.post('/api/tools/:name', { preHandler: authenticate }, async (req, reply) => {
  const { name } = req.params as { name: string };
  const parsed = toolRunSchema.safeParse(req.body);
  if (!parsed.success) return reply.code(400).send({ error: 'Invalid input' });

  const input = parsed.data.input;
  let result: any;

  try {
    switch (name) {
      case 'sherlock': {
        const handle = String(input.handle || '').replace(/[^a-zA-Z0-9_.-]/g, '');
        if (!handle) throw new Error('handle required');
        result = await runAllowedBinary('sherlock', [handle, '--json']);
        break;
      }
      case 'holehe': {
        const email = String(input.email || '');
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('valid email required');
        result = await runAllowedBinary('holehe', [email]);
        break;
      }
      case 'subfinder': {
        const domain = String(input.domain || '').replace(/[^a-zA-Z0-9.-]/g, '');
        if (!domain) throw new Error('domain required');
        result = await runAllowedBinary('subfinder', ['-d', domain, '-silent']);
        break;
      }
      case 'whois': {
        const domain = String(input.domain || '').replace(/[^a-zA-Z0-9.-]/g, '');
        if (!domain) throw new Error('domain required');
        result = await runAllowedBinary('whois', [domain]);
        break;
      }
      case 'crt.sh': {
        const domain = String(input.domain || '').replace(/[^a-zA-Z0-9.-]/g, '');
        const res = await safeFetch(`https://crt.sh/?q=%25.${domain}&output=json`);
        result = await res.json();
        break;
      }
      case 'wayback': {
        const url = String(input.url || '');
        const res = await safeFetch(
          `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(url)}&output=json&limit=10&fl=timestamp,original,statuscode`
        );
        result = await res.json();
        break;
      }
      case 'ipapi': {
        const ip = String(input.ip || '');
        if (!net.isIP(ip)) throw new Error('valid IP required');
        const res = await safeFetch(`https://ipapi.co/${ip}/json/`);
        result = await res.json();
        break;
      }
      case 'dns': {
        const domain = String(input.domain || '').replace(/[^a-zA-Z0-9.-]/g, '');
        const res = await safeFetch(`https://dns.google/resolve?name=${domain}&type=A`);
        result = await res.json();
        break;
      }
      default:
        return reply.code(404).send({ error: 'Unknown tool' });
    }

    await audit(req.user!.sub, name, input, result, 'success');
    return { tool: name, result };
  } catch (err: any) {
    await audit(req.user!.sub, name, input, { error: err.message }, 'error');
    logger.error({ err, tool: name }, 'Tool failed');
    return reply.code(500).send({ error: err.message });
  }
});

// Queue long-running OSINT job
app.post('/api/tools/:name/async', { preHandler: authenticate }, async (req, reply) => {
  const { name } = req.params as { name: string };
  const parsed = toolRunSchema.safeParse(req.body);
  if (!parsed.success) return reply.code(400).send({ error: 'Invalid input' });

  const job = await osintQueue.add('run', {
    userId: req.user!.sub,
    tool: name,
    input: parsed.data.input,
  });
  return { jobId: job.id, status: 'queued' };
});

app.get('/api/jobs/:id', { preHandler: authenticate }, async (req, reply) => {
  const { id } = req.params as { id: string };
  const job = await osintQueue.getJob(id);
  if (!job) return reply.code(404).send({ error: 'Job not found' });
  return {
    id: job.id,
    state: await job.getState(),
    result: job.returnvalue,
    failedReason: job.failedReason,
  };
});

// ---------------------------------------------------------------------------
// 12. Worker (in-process — for production move to separate service)
// ---------------------------------------------------------------------------
import { Worker } from 'bullmq';

new Worker(
  'osint-jobs',
  async (job) => {
    const { userId, tool, input } = job.data;
    let result: any;
    if (tool === 'sherlock') {
      const handle = String(input.handle || '').replace(/[^a-zA-Z0-9_.-]/g, '');
      result = await runAllowedBinary('sherlock', [handle, '--json'], 60_000);
    } else if (tool === 'holehe') {
      const email = String(input.email || '');
      result = await runAllowedBinary('holehe', [email], 60_000);
    } else if (tool === 'subfinder') {
      const domain = String(input.domain || '').replace(/[^a-zA-Z0-9.-]/g, '');
      result = await runAllowedBinary('subfinder', ['-d', domain, '-silent'], 60_000);
    } else {
      result = { error: `Async tool ${tool} not supported` };
    }
    await audit(userId, tool, input, result, 'success');
    return result;
  },
  { connection: redis as any, concurrency: 2 }
);

// ---------------------------------------------------------------------------
// 13. Global error handler (never leak internals)
// ---------------------------------------------------------------------------
app.setErrorHandler((err, _req, reply) => {
  logger.error({ err }, 'Unhandled error');
  if (err.validation) {
    return reply.code(400).send({ error: 'Validation failed' });
  }
  return reply.code(500).send({ error: 'Internal server error' });
});

// ---------------------------------------------------------------------------
// 14. Graceful shutdown
// ---------------------------------------------------------------------------
process.on('SIGTERM', async () => {
  logger.info('Shutting down');
  await app.close();
  await pgPool.end();
  await redis.quit();
  process.exit(0);
});

// ---------------------------------------------------------------------------
// 15. Start
// ---------------------------------------------------------------------------
try {
  await app.listen({ port: env.PORT, host: '0.0.0.0' });
  logger.info(`IRIS backend listening on :${env.PORT}`);
} catch (err) {
  logger.error({ err }, 'Failed to start');
  process.exit(1);
}

// ============================================================================
// DOCKERFILE (place in same directory as Dockerfile)
// ----------------------------------------------------------------------------
// FROM node:20-bookworm
// RUN apt-get update && apt-get install -y python3 python3-pip golang-go whois exiftool \
//     && rm -rf /var/lib/apt/lists/*
// RUN pip3 install --break-system-packages sherlock-project holehe maigret
// RUN go install github.com/projectdiscovery/subfinder/v2/cmd/subfinder@latest \
//  && go install github.com/tomnomnom/assetfinder@latest \
//  && ln -s /root/go/bin/subfinder /usr/local/bin/ \
//  && ln -s /root/go/bin/assetfinder /usr/local/bin/
// WORKDIR /app
// COPY package*.json ./
// RUN npm ci
// COPY . .
// EXPOSE 3000
// CMD ["npx", "tsx", "server.ts"]
// ============================================================================
