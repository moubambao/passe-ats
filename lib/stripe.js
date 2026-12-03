// Paiement Stripe sans dépendance ni base de données.
// Le « code de forfait » remis au client est l'identifiant de sa session Checkout (cs_...).
// Les crédits consommés sont comptés dans les métadonnées du PaymentIntent, côté Stripe.

const API = () => (process.env.STRIPE_API_BASE || 'https://api.stripe.com') + '/v1';
const KEY = () => process.env.STRIPE_SECRET_KEY || '';
const APP = 'passe-ats';
const VALIDITY_DAYS = Number(process.env.CREDITS_VALIDITY_DAYS || 365);

export function stripeEnabled() { return /^(sk|rk)_(test|live)_/.test(KEY()); }

function int(v, d) { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : d; }

// Offres : prix en centimes d'euro, modifiables par variables d'environnement.
export function plans() {
  return [
    { id: 'solo', name: process.env.PLAN_SOLO_NAME || '1 CV optimisé',
      cents: int(process.env.PLAN_SOLO_CENTS, 690), credits: int(process.env.PLAN_SOLO_CREDITS, 3),
      desc: process.env.PLAN_SOLO_DESC || 'Pour une candidature : 3 générations IA, retouches comprises.' },
    { id: 'pack', name: process.env.PLAN_PACK_NAME || 'Pack 5 candidatures',
      cents: int(process.env.PLAN_PACK_CENTS, 1490), credits: int(process.env.PLAN_PACK_CREDITS, 15),
      desc: process.env.PLAN_PACK_DESC || 'Un CV adapté à chaque offre : 15 générations IA.' },
  ];
}
export function publicPlans() {
  return plans().map(p => ({ id: p.id, name: p.name, credits: p.credits, desc: p.desc,
    price: (p.cents / 100).toFixed(2).replace('.', ',') + ' €' }));
}

function form(obj, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') form(v, key, out); else out.append(key, String(v));
  }
  return out;
}

async function call(method, path, params) {
  const init = { method, headers: { Authorization: 'Bearer ' + KEY() } };
  if (params) { init.headers['Content-Type'] = 'application/x-www-form-urlencoded'; init.body = form(params).toString(); }
  let r;
  try { r = await fetch(API() + path, init); } catch { throw Object.assign(new Error('stripe_unreachable'), { status: 502 }); }
  let data = null; try { data = await r.json(); } catch {}
  if (!r.ok) throw Object.assign(new Error(data?.error?.message || 'stripe_error'), { status: r.status });
  return data;
}

export function isStripeCode(code) { return /^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(String(code || '').trim()); }

export async function createCheckout({ planId, origin }) {
  const plan = plans().find(p => p.id === planId);
  if (!plan) throw Object.assign(new Error('Offre inconnue.'), { status: 400 });
  const meta = { app: APP, plan: plan.id, credits: plan.credits };
  const session = await call('POST', '/checkout/sessions', {
    mode: 'payment',
    locale: 'fr',
    success_url: origin + '/?session_id={CHECKOUT_SESSION_ID}',
    cancel_url: origin + '/?paiement=annule',
    allow_promotion_codes: true,
    line_items: [{ quantity: 1, price_data: { currency: 'eur', unit_amount: plan.cents,
      product_data: { name: 'Passe-ATS — ' + plan.name, description: plan.desc } } }],
    metadata: meta,
    payment_intent_data: { metadata: { ...meta, used: 0 }, description: 'Passe-ATS — ' + plan.name },
    custom_text: { submit: { message: "Paiement unique, sans abonnement. En payant, vous acceptez les conditions générales de vente et demandez l'accès immédiat au service : vous renoncez à votre droit de rétractation dès la première utilisation." } },
  });
  return { url: session.url, id: session.id };
}

// Renvoie l'état d'un achat : { ok, credits, total, pi, used } ou { ok:false, reason }.
export async function lookup(code) {
  code = String(code || '').trim();
  if (!isStripeCode(code)) return { ok: false, reason: 'invalid' };
  let s;
  try { s = await call('GET', `/checkout/sessions/${code}?expand[]=payment_intent.latest_charge`); }
  catch (e) { return { ok: false, reason: e.status === 404 || e.status === 400 ? 'invalid' : 'unavailable' }; }
  if (s.metadata?.app !== APP) return { ok: false, reason: 'invalid' };
  if (s.payment_status !== 'paid') return { ok: false, reason: 'unpaid' };
  const pi = s.payment_intent && typeof s.payment_intent === 'object' ? s.payment_intent : null;
  if (!pi) return { ok: false, reason: 'invalid' };
  if (pi.latest_charge && typeof pi.latest_charge === 'object' && pi.latest_charge.refunded) return { ok: false, reason: 'refunded' };
  if (Date.now() / 1000 - Number(s.created || 0) > VALIDITY_DAYS * 86400) return { ok: false, reason: 'expired' };
  const total = int(s.metadata.credits, 0);
  const used = Math.max(0, parseInt(pi.metadata?.used, 10) || 0);
  const credits = Math.max(0, total - used);
  if (credits <= 0) return { ok: false, reason: 'exhausted', total, used, credits: 0 };
  return { ok: true, credits, total, used, pi: pi.id };
}

export async function setUsed(pi, used) {
  await call('POST', `/payment_intents/${pi}`, { metadata: { used: Math.max(0, used) } });
}

export const REASONS = {
  invalid: 'Code de forfait refusé.',
  unpaid: "Ce paiement n'a pas abouti : aucun crédit n'a été débité.",
  refunded: 'Cet achat a été remboursé : le code est désactivé.',
  expired: 'Ce forfait a expiré.',
  exhausted: 'Vos crédits sont épuisés. Reprenez un forfait pour continuer.',
  unavailable: 'Vérification du paiement momentanément impossible : réessayez dans un instant.',
};
