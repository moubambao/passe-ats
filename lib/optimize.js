// Core of the /api/optimize endpoint, runtime-agnostic (Web Request/Response).
// Validates the input, enforces the optional access code and a per-IP rate limit,
// then streams the model's answer back as plain text.
import { buildPrompt } from './prompt.js';
import { stripeEnabled, publicPlans, createCheckout, lookup, setUsed, isStripeCode, REASONS } from './stripe.js';

const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-5';
const MAX_CV = 20000;      // characters
const MAX_JOB = 8000;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = Number(process.env.RATE_LIMIT_PER_10MIN || 6); // per IP, best effort (in-memory)
const hits = new Map();

function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < RATE_WINDOW_MS);
  if (arr.length >= RATE_MAX) { hits.set(ip, arr); return true; }
  arr.push(now); hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return false;
}

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}

function codeList() {
  return String(process.env.ACCESS_CODES || process.env.ACCESS_CODE || '').split(/[,;\s]+/).map(c => c.trim()).filter(Boolean);
}
// Codes « maison » (liste ACCESS_CODES). Sans liste ni Stripe, l'accès reste ouvert comme avant.
function codeValid(code) {
  const list = codeList(); if (!list.length) return !stripeEnabled();
  const c = String(code || '').trim().toLowerCase();
  return list.some(x => x.toLowerCase() === c);
}
function clientIp(request) {
  return request.headers.get('x-forwarded-for')?.split(',')[0].trim() || request.headers.get('x-real-ip') || 'local';
}
function siteOrigin(request) {
  const fixed = String(process.env.SITE_URL || '').trim().replace(/\/+$/, '');
  if (/^https?:\/\/[^\s/]+$/.test(fixed)) return fixed;
  const host = request.headers.get('x-forwarded-host') || request.headers.get('host');
  if (host && /^[A-Za-z0-9.:-]+$/.test(host)) {
    const proto = request.headers.get('x-forwarded-proto') || (/^(localhost|127\.)/.test(host) ? 'http' : 'https');
    return `${proto === 'http' ? 'http' : 'https'}://${host}`;
  }
  return new URL(request.url).origin;
}
function legal() {
  const e = process.env;
  return { name: e.LEGAL_NAME || '', status: e.LEGAL_STATUS || '', siret: e.LEGAL_SIRET || '', address: e.LEGAL_ADDRESS || '',
    email: e.LEGAL_EMAIL || '', vat: e.LEGAL_VAT || '', mediator: e.LEGAL_MEDIATOR || '' };
}

export function configResponse() {
  return json(200, {
    ai: Boolean(process.env.ANTHROPIC_API_KEY),
    accessCode: codeList().length > 0 || stripeEnabled(),
    stripe: stripeEnabled(),
    plans: stripeEnabled() ? publicPlans() : [],
    legal: legal(),
    whatsapp: String(process.env.WHATSAPP_NUMBER || '').replace(/[^0-9]/g, ''),
    offer: process.env.OFFER_TEXT || '',
    waMessage: process.env.WA_MESSAGE || '',
    model: MODEL,
  });
}

export async function codeResponse(request) {
  if (request.method !== 'POST') return json(405, { error: 'Méthode non autorisée' });
  let body; try { body = await request.json(); } catch { return json(400, { error: 'Requête invalide' }); }
  if (stripeEnabled() && isStripeCode(body.code)) {
    const a = await lookup(body.code);
    if (a.ok) return json(200, { ok: true, credits: a.credits, total: a.total });
    return json(a.reason === 'unavailable' ? 503 : 401, { ok: false, reason: a.reason, error: REASONS[a.reason] });
  }
  if (!codeList().length && !stripeEnabled()) return json(200, { ok: true });
  return codeValid(body.code) ? json(200, { ok: true }) : json(401, { ok: false, error: 'Code refusé ou expiré.' });
}

// POST /api/checkout { plan } -> { url } : ouvre une page de paiement Stripe.
export async function checkoutResponse(request) {
  if (request.method !== 'POST') return json(405, { error: 'Méthode non autorisée' });
  if (!stripeEnabled()) return json(503, { error: "Le paiement en ligne n'est pas encore activé sur ce site." });
  let body; try { body = await request.json(); } catch { return json(400, { error: 'Requête invalide' }); }
  if (rateLimited('pay:' + clientIp(request))) return json(429, { error: 'Trop de tentatives : réessayez dans quelques minutes.' });
  try {
    const { url } = await createCheckout({ planId: String(body.plan || ''), origin: siteOrigin(request) });
    return json(200, { url });
  } catch (e) {
    if (e.status === 400 && e.message === 'Offre inconnue.') return json(400, { error: e.message });
    console.error('checkout', e.status, e.message);
    return json(502, { error: 'Le paiement est momentanément indisponible : réessayez dans un instant.' });
  }
}

export async function optimizeResponse(request) {
  if (request.method !== 'POST') return json(405, { error: 'Méthode non autorisée' });
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return json(503, { error: "L'IA n'est pas configurée sur ce serveur (ANTHROPIC_API_KEY manquante)." });

  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'Requête invalide' }); }
  const cv = String(body.cv || '').trim();
  const job = String(body.job || '').trim();
  if (cv.length < 80) return json(400, { error: 'Le CV est trop court pour être optimisé.' });
  if (cv.length > MAX_CV) return json(413, { error: `Le CV dépasse ${MAX_CV} caractères : raccourcissez-le.` });
  if (job.length > MAX_JOB) return json(413, { error: `L'offre dépasse ${MAX_JOB} caractères : gardez l'essentiel (missions, profil).` });

  // Accès : achat Stripe (crédits décomptés) ou code « maison ».
  let paid = null;
  if (stripeEnabled() && isStripeCode(body.code)) {
    const a = await lookup(body.code);
    if (!a.ok) return json(a.reason === 'unavailable' ? 503 : 401, { error: REASONS[a.reason], reason: a.reason });
    paid = a;
  } else if (!codeValid(body.code)) return json(401, { error: "Code de forfait refusé ou expiré." });

  const ip = clientIp(request);
  if (rateLimited(ip)) return json(429, { error: 'Trop de demandes depuis votre connexion : réessayez dans quelques minutes.' });

  // Le crédit est débité avant l'appel à l'IA, puis rendu si la génération échoue.
  let debited = false;
  if (paid) { try { await setUsed(paid.pi, paid.used + 1); debited = true; } catch (e) { console.error('debit', e.message); } }
  const refund = async () => { if (debited) { debited = false; try { await setUsed(paid.pi, paid.used); } catch (e) { console.error('refund', e.message); } } };

  const prompt = buildPrompt({
    cv, job,
    missing: Array.isArray(body.missing) ? body.missing.map(String) : [],
    lang: ['auto', 'fr', 'en'].includes(body.lang) ? body.lang : 'auto',
    tone: ['sobre', 'impact', 'concis', 'detaille'].includes(body.tone) ? body.tone : 'sobre',
  });

  let upstream;
  try {
    upstream = await fetch((process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com') + '/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: MODEL, max_tokens: 4000, temperature: 0.3, stream: true, messages: [{ role: 'user', content: prompt }] }),
      signal: request.signal,
    });
  } catch (e) {
    await refund();
    return json(502, { error: "Impossible de joindre le service d'IA." });
  }
  if (!upstream.ok) {
    await refund();
    let detail = '';
    try { detail = (await upstream.json()).error?.message || ''; } catch {}
    const status = upstream.status === 429 ? 429 : upstream.status === 401 ? 503 : 502;
    const billing = /credit balance|billing/i.test(detail);
    return json(billing ? 503 : status, { error: billing ? "Le service d'IA est momentanément indisponible (crédit épuisé côté administrateur). La génération gratuite reste disponible." : status === 429 ? "Le service d'IA est saturé : réessayez dans un instant." : status === 503 ? "Clé d'API invalide côté serveur." : `Erreur du service d'IA${detail ? ' : ' + detail : ''}.` });
  }

  // Re-stream: SSE from Anthropic -> plain text deltas to the browser.
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  let produced = false;
  const stream = new ReadableStream({
    async start(controller) {
      const reader = upstream.body.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const events = buffer.split('\n\n');
          buffer = events.pop();
          for (const ev of events) {
            const line = ev.split('\n').find(l => l.startsWith('data:'));
            if (!line) continue;
            let data;
            try { data = JSON.parse(line.slice(5).trim()); } catch { continue; }
            if (data.type === 'content_block_delta' && data.delta?.type === 'text_delta') { produced = true; controller.enqueue(encoder.encode(data.delta.text)); }
            else if (data.type === 'error') { await refund(); controller.enqueue(encoder.encode('\u0000ERR' + (data.error?.message || 'Erreur du service'))); }
          }
        }
        if (!produced) await refund();
      } catch (e) {
        await refund();
        controller.enqueue(encoder.encode('\u0000ERR' + 'Flux interrompu.'));
      } finally {
        controller.close();
      }
    },
    cancel() { try { upstream.body.cancel(); } catch {} },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no',
    ...(paid ? { 'X-Credits-Left': String(Math.max(0, paid.credits - (debited ? 1 : 0))) } : {}) } });
}
