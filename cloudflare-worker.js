/* =====================================================================
   BLADE SOCIETY — Worker Cloudflare (notifications push web)
   - POST /subscribe : enregistre l'abonnement du barber (KV "SUBS")
   - POST /notify    : envoie une notification push au barber
   Variables à définir (Settings → Variables) :
     VAPID_PUBLIC   (texte)   = clé publique VAPID
     VAPID_PRIVATE  (secret)  = clé privée VAPID
     VAPID_SUBJECT  (texte)   = mailto:ton-email   (ex: mailto:contact@bladesociety.fr)
   Email de confirmation client (route POST /email, via Brevo) :
     BREVO_API_KEY  (secret)  = clé API Brevo (xkeysib-...)
     SENDER_EMAIL   (texte)   = contact@bladesociety.fr  (expéditeur vérifié dans Brevo)
     SENDER_NAME    (texte)   = Blade Society
   AUCUN SMS n'est envoyé (décision du 28-29/12/2026) : code de vérification, confirmation et
     rappels partent par email. SMS_SENDER ne sert plus.
   Rappels automatiques (Cron Trigger) : email la veille (~24h) + email ~4h avant
     FIREBASE_DB_URL (texte)  = https://blade-society-default-rtdb.europe-west1.firebasedatabase.app
     SITE_URL        (texte, optionnel) = https://bladesociety.fr
     + Cron Trigger (Settings -> Triggers -> Cron) : chaque minute, soit cinq étoiles
       (liste d'attente chaque minute, rappels toutes les 10 min)
   Espace barbier :
     PLANNING_PW    (secret)  = mot de passe de connexion de Giovany. JAMAIS dans le code :
                                ce fichier et le site sont publics.
     BARBER_PW      (secret)  = mot de passe admin (photos, textes)
   Binding KV (Settings → Variables → KV Namespace Bindings) :
     Variable name = SUBS

   VÉRIFICATION PAR EMAIL (anti fausses réservations / no-shows)
   - POST /otp/send   {phone, email, ac}               -> envoie un code à 6 chiffres par email
                                                          {skip:true} si le numéro est déjà vérifié ou le client connecté
   - POST /otp/verify {phone, email, code, challenge}  -> valide le code et mémorise le numéro
   ===================================================================== */

const OTP_VERIFIED_TTL_S  = 180 * 24 * 3600; // un client vérifié le reste 180 jours

export default {
  async fetch(req, env, ctx) {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const url = new URL(req.url);
    try {
      /* ====== Connexion de l'espace barbier : mot de passe -> jeton de session ====== */
      if (url.pathname === '/login' && req.method === 'POST') {
        const { pw } = await req.json();
        const k = 'lg:' + (req.headers.get('CF-Connecting-IP') || 'unknown');
        const fails = parseInt((await env.SUBS.get(k)) || '0', 10);
        if (fails >= LOGIN_MAX_FAILS) return reply({ error: 'too_many' }, 429, cors);
        if (!(await isBarber(pw, env))) {
          await env.SUBS.put(k, String(fails + 1), { expirationTtl: 3600 });
          return reply({ error: 'unauthorized' }, 401, cors);
        }
        return reply({ ok: true, token: await makeSession(env) }, 200, cors);
      }
      /* ====== Comptes clients (voir plus bas) ====== */
      if (url.pathname.indexOf('/account/') === 0 && req.method === 'POST') return await accountRoutes(url.pathname, req, env, cors);
      /* ====== Liste d'attente (voir plus bas) ====== */
      if (url.pathname.indexOf('/wait/') === 0 && req.method === 'POST') {
        if (!env.FIREBASE_DB_URL) return reply({ error: 'not configured' }, 503, cors);
        return await waitRoutes(url.pathname, req, env, ctx, cors);
      }

      if (url.pathname === '/subscribe' && req.method === 'POST') {
        const sub = await req.json();
        if (!sub || !sub.endpoint || !sub.keys) return reply({ error: 'bad subscription' }, 400, cors);
        await env.SUBS.put('barber', JSON.stringify(sub));
        return reply({ ok: true }, 200, cors);
      }
      if (url.pathname === '/notify' && req.method === 'POST') {
        const { title, body, url: clickUrl } = await req.json();
        const raw = await env.SUBS.get('barber');
        if (!raw) return reply({ error: 'no subscription' }, 404, cors);
        const sub = JSON.parse(raw);
        const payload = JSON.stringify({
          title: title || 'Blade Society',
          body: body || 'Nouvelle réservation',
          url: clickUrl || '/',
        });
        const res = await sendPush(sub, payload, env);
        if (res.status === 404 || res.status === 410) await env.SUBS.delete('barber'); // abonnement expiré
        return reply({ ok: res.ok, status: res.status }, 200, cors);
      }

      /* ====== CMS : galerie photos (gérée par Giovany) ====== */
      if (url.pathname === '/gallery' && req.method === 'GET') {
        const g = await env.SUBS.get('gallery');
        return reply({ photos: g ? JSON.parse(g) : [] }, 200, cors);
      }
      if (url.pathname === '/gallery/add' && req.method === 'POST') {
        const { pw, file } = await req.json();
        if (pw !== env.BARBER_PW) return reply({ error: 'unauthorized' }, 401, cors);
        if (!file) return reply({ error: 'no file' }, 400, cors);
        const up = await cloudinaryUpload(file, env);
        if (!up || !up.secure_url) return reply({ error: 'upload failed', detail: up }, 502, cors);
        const list = JSON.parse((await env.SUBS.get('gallery')) || '[]');
        list.unshift({ url: up.secure_url, id: up.public_id });   // la nouvelle photo passe en premier
        await env.SUBS.put('gallery', JSON.stringify(list));
        return reply({ photos: list }, 200, cors);
      }
      if (url.pathname === '/gallery/remove' && req.method === 'POST') {
        const { pw, id } = await req.json();
        if (pw !== env.BARBER_PW) return reply({ error: 'unauthorized' }, 401, cors);
        let list = JSON.parse((await env.SUBS.get('gallery')) || '[]');
        list = list.filter(p => p.id !== id);
        await env.SUBS.put('gallery', JSON.stringify(list));
        cloudinaryDestroy(id, env);   // libère le stockage Cloudinary (best-effort)
        return reply({ photos: list }, 200, cors);
      }
      if (url.pathname === '/content' && req.method === 'GET') {
        const c = await env.SUBS.get('content');
        return reply({ content: c ? JSON.parse(c) : {}, extra: await extraGet(env) }, 200, cors);
      }
      if (url.pathname === '/content' && req.method === 'POST') {
        const { pw, content } = await req.json();
        if (!(await isBarber(pw, env))) return reply({ error: 'unauthorized' }, 401, cors);
        await env.SUBS.put('content', JSON.stringify(content || {}));
        return reply({ ok: true }, 200, cors);
      }

      /* ====== Créneaux ajoutés par Giovany hors de ses horaires habituels (ex. mardi à 19h30) ======
         {pw, date, times:[…], off} : ajoute (ou retire si off) ces heures pour ce jour-là seulement.
         Rangés à part des textes et horaires : enregistrer l'un ne peut pas effacer l'autre. */
      if (url.pathname === '/extra' && req.method === 'POST') {
        const b = await req.json();
        if (!(await isBarber(b.pw, env))) return reply({ error: 'unauthorized' }, 401, cors);
        const date = String(b.date || ''), times = Array.isArray(b.times) ? b.times.map(String) : [];
        if (!times.length || times.length > 30 || times.some(t => !SLOT_KEY.test(date + '_' + t))) return reply({ error: 'bad_request' }, 400, cors);
        const map = await extraGet(env);
        const rest = (map[date] || []).filter(t => times.indexOf(t) < 0);
        map[date] = b.off ? rest : rest.concat(times).sort();
        if (!map[date].length) delete map[date];
        await env.SUBS.put('extra', JSON.stringify(map));
        return reply({ ok: true, extra: map }, 200, cors);
      }

      /* ====== Fichier clients de Giovany ======
         /clients : les comptes créés + les noms qu'il a choisis pour lui.
         Les rendez-vous et les téléphones viennent de /contacts et /history. */
      if (url.pathname === '/clients' && req.method === 'POST') {
        const { pw } = await req.json();
        if (!(await isBarber(pw, env))) return reply({ error: 'unauthorized' }, 401, cors);
        return reply({ ok: true, accounts: await acList(env), names: JSON.parse((await env.SUBS.get('cnames')) || '{}'),
          reach: await promoReach(env), promos: JSON.parse((await env.SUBS.get('promos')) || '[]') }, 200, cors);
      }
      /* Offre envoyée en notification à tous les comptes qui l'acceptent (voir promoSend). */
      if (url.pathname === '/promo/send' && req.method === 'POST') {
        const b = await req.json();
        if (!(await isBarber(b.pw, env))) return reply({ error: 'unauthorized' }, 401, cors);
        return await promoSend(b, env, cors);
      }
      /* Nom interne {pw, id, name} : visible par Giovany seulement ; vide = on revient au nom donné par le client. */
      if (url.pathname === '/clients/rename' && req.method === 'POST') {
        const b = await req.json();
        if (!(await isBarber(b.pw, env))) return reply({ error: 'unauthorized' }, 401, cors);
        const id = String(b.id || ''), name = String(b.name || '').trim().slice(0, 60);
        if (!/^[tmn]:.{1,120}$/.test(id)) return reply({ error: 'bad_request' }, 400, cors);
        const map = JSON.parse((await env.SUBS.get('cnames')) || '{}');
        if (name) map[id] = name; else delete map[id];
        await env.SUBS.put('cnames', JSON.stringify(map));
        return reply({ ok: true, names: map }, 200, cors);
      }

      /* ====== Coordonnées privées du client (tél) — lisibles seulement par le barber ====== */
      if (url.pathname === '/contact' && req.method === 'POST') {        // enregistre (à la réservation)
        const b = await req.json();
        if (!b || !b.key) return reply({ error: 'bad' }, 400, cors);
        await saveContactKV(env, b.key, b);
        // cette personne a son rendez-vous : elle quitte la liste d'attente de ce jour-là
        const tel = normalizeFrPhone(b.phone), day = String(b.key).slice(0, 10);
        if (tel) {
          const id = await waitId(env, day, tel);
          if (await waitGet(env, day, id)) await waitRemove(env, day, id);
        }
        return reply({ ok: true }, 200, cors);
      }
      /* Déplace un contact d'un créneau à l'autre en UNE SEULE lecture-écriture.
         Indispensable : un /contact + un /contact/remove lancés en parallèle lisent
         la même version de la liste et le dernier à écrire efface le travail de l'autre
         — le numéro du client était perdu à chaque déplacement de rendez-vous. */
      if (url.pathname === '/contact/move' && req.method === 'POST') {
        const b = await req.json();
        if (!b || !b.from || !b.to) return reply({ error: 'bad' }, 400, cors);
        const raw = await env.SUBS.get('contacts');
        const map = raw ? JSON.parse(raw) : {};
        const c = map[b.from];
        if (c) { map[b.to] = c; delete map[b.from]; await env.SUBS.put('contacts', JSON.stringify(map)); }
        return reply({ ok: true, moved: !!c }, 200, cors);
      }
      if (url.pathname === '/contact/remove' && req.method === 'POST') { // supprime (à l'annulation)
        const b = await req.json();
        if (!b || !b.key) return reply({ error: 'bad' }, 400, cors);
        const raw = await env.SUBS.get('contacts');
        if (raw) { const map = JSON.parse(raw); delete map[b.key]; await env.SUBS.put('contacts', JSON.stringify(map)); }
        return reply({ ok: true }, 200, cors);
      }
      if (url.pathname === '/contacts' && req.method === 'POST') {       // lecture (barber connecté)
        const { pw } = await req.json();
        if (!(await isBarber(pw, env))) return reply({ error: 'unauthorized' }, 401, cors);
        const raw = await env.SUBS.get('contacts');
        return reply({ contacts: raw ? JSON.parse(raw) : {} }, 200, cors);
      }

      /* ====== Historique des évènements (réservé au barber) ======
         Chaque réservation / annulation / déplacement y laisse une trace horodatée,
         avec sa PROVENANCE (client ou barber). Sans ce journal, un RDV annulé
         disparaissait sans laisser de trace. Écriture ouverte (comme /contact),
         lecture réservée au barber connecté. */
      if (url.pathname === '/history/log' && req.method === 'POST') {
        const b = await req.json();
        const type = String((b && b.type) || '');
        if (['created', 'cancelled', 'moved'].indexOf(type) < 0) return reply({ error: 'bad_type' }, 400, cors);
        await logHistoryKV(env, { ...b, type, source: b.source === 'barber' ? 'barber' : 'client' });
        return reply({ ok: true }, 200, cors);
      }
      if (url.pathname === '/history' && req.method === 'POST') {         // lecture (barber connecté)
        const { pw } = await req.json();
        if (!(await isBarber(pw, env))) return reply({ error: 'unauthorized' }, 401, cors);
        const raw = await env.SUBS.get('history');
        return reply({ history: raw ? JSON.parse(raw) : [] }, 200, cors);
      }
      /* ====== Contrôle santé : solde SMS + quota email Brevo (réservé au barber) ======
         Interroge l'API Brevo (GET /v3/account) pour connaître les crédits restants,
         sans avoir à se connecter au tableau de bord. */
      if (url.pathname === '/health' && req.method === 'POST') {
        const { pw } = await req.json();
        if (!(await isBarber(pw, env))) return reply({ error: 'unauthorized' }, 401, cors);
        if (!env.BREVO_API_KEY) return reply({ error: 'no_api_key' }, 503, cors);
        try {
          const r = await fetch('https://api.brevo.com/v3/account', {
            headers: { 'api-key': env.BREVO_API_KEY, 'accept': 'application/json' },
          });
          if (!r.ok) return reply({ error: 'brevo_status', status: r.status }, 502, cors);
          const acc = await r.json();
          const plan = Array.isArray(acc.plan) ? acc.plan : [];
          let smsCredits = null, emailCredits = null;
          for (const p of plan) {
            const type = String(p.type || '').toLowerCase();
            const ct = String(p.creditsType || '').toLowerCase();
            if (type.indexOf('sms') >= 0 || ct.indexOf('sms') >= 0) smsCredits = p.credits;
            else if (ct.indexOf('sendlimit') >= 0 || type.indexOf('free') >= 0 || type.indexOf('payasyougo') >= 0) emailCredits = p.credits;
          }
          return reply({
            ok: true,
            account_email: acc.email || '',
            sms_config: !!env.SMS_SENDER,
            sms_sender: env.SMS_SENDER || '(non défini)',
            sms_credits: smsCredits,
            firebase_db_url: !!env.FIREBASE_DB_URL,          // indispensable aux rappels (Cron + /reminder-now)
            last_sms_error: JSON.parse((await env.SUBS.get('smsErr')) || 'null'),
            // RDV dont le rappel de la veille est parti (par email depuis le 29/12/2026)
            reminded_sms: Object.keys(JSON.parse((await env.SUBS.get('reminded24')) || '{}')).sort(),
            email_credits: emailCredits,
            plan,
          }, 200, cors);
        } catch (e) { return reply({ error: 'brevo_failed' }, 502, cors); }
      }
      /* Diagnostic SMS : derniers évènements Brevo (envoyé / délivré / rejeté…) avec la raison.
         Lecture seule, réservée au barbier. Numéros masqués sauf les 4 derniers chiffres. */
      if (url.pathname === '/sms-status' && req.method === 'POST') {
        const { pw, days } = await req.json();
        if (!(await isBarber(pw, env))) return reply({ error: 'unauthorized' }, 401, cors);
        if (!env.BREVO_API_KEY) return reply({ error: 'no_api_key' }, 503, cors);
        try {
          const d = Math.min(Math.max(parseInt(days, 10) || 7, 1), 90);
          const r = await fetch('https://api.brevo.com/v3/transactionalSMS/statistics/events?limit=50&sort=desc&days=' + d, {
            headers: { 'api-key': env.BREVO_API_KEY, 'accept': 'application/json' },
          });
          const txt = await r.text();
          if (!r.ok) return reply({ error: 'brevo_status', status: r.status, detail: txt.slice(0, 300) }, 502, cors);
          const j = JSON.parse(txt || '{}');
          const events = (j.events || []).map(e => ({
            date: e.date, event: e.event, reason: e.reason || '', tag: e.tag || '',
            phone: '…' + String(e.phoneNumber || '').slice(-4),
          }));
          return reply({ ok: true, sender: env.SMS_SENDER || '(non défini)', count: events.length, events }, 200, cors);
        } catch (e) { return reply({ error: 'brevo_failed', detail: String(e).slice(0, 200) }, 502, cors); }
      }
      if (url.pathname === '/run-reminders' && req.method === 'POST') {  // déclenche les rappels à la main (test)
        const { pw } = await req.json();
        if (pw !== env.BARBER_PW) return reply({ error: 'unauthorized' }, 401, cors);
        await sendReminders(env);
        return reply({ ok: true }, 200, cors);
      }

      /* ====== Email de confirmation au client (via Brevo) ====== */
      if (url.pathname === '/email' && req.method === 'POST') {
        if (!env.BREVO_API_KEY || !env.SENDER_EMAIL) return reply({ error: 'email not configured' }, 503, cors);
        const b = await req.json();
        if (!b || !b.to_email) return reply({ error: 'no recipient' }, 400, cors);
        const r = await sendBrevoEmail(b, env);
        return reply({ ok: r.ok, status: r.status }, 200, cors);
      }

      /* La route publique POST /sms a été SUPPRIMÉE (2026-07-19).
         Elle envoyait n'importe quel texte à n'importe quel numéro sans aucun contrôle :
         une fois SMS_SENDER activé, n'importe qui connaissant l'URL du Worker pouvait
         vider le crédit SMS de Giovany. Plus aucun appelant légitime depuis que la
         confirmation de rendez-vous se fait uniquement par email.
         Depuis le 29/12/2026, plus aucun SMS ne part. */

      /* ====== Résolution d'un lien court reçu par SMS (bladesociety.fr/?r=XXXXXXX) ======
         Rend au site les informations du rendez-vous pour ouvrir l'écran de gestion,
         y compris sur un appareil qui n'a jamais servi à réserver.
         Même modèle de sécurité que le lien de l'email : connaître le code suffit,
         et il expire au bout de 14 jours. */
      if (url.pathname.indexOf('/link/') === 0 && (req.method === 'GET' || req.method === 'POST')) {
        const code = url.pathname.slice(6);
        if (!/^[A-Za-z0-9_-]{4,16}$/.test(code)) return reply({ error: 'bad_code' }, 400, cors);
        const raw = await env.SUBS.get('lnk:' + code);
        if (!raw) return reply({ error: 'expired' }, 404, cors);
        return reply(JSON.parse(raw), 200, cors);
      }

      /* ====== Ancien rappel SMS immédiat (RDV à moins de 24h) : l'email de confirmation suffit ======
         Route gardée pour les pages encore en cache. */
      if (url.pathname === '/reminder-now' && req.method === 'POST') return reply({ ok: true, skipped: 'sms_off' }, 200, cors);

      /* ====== Vérification par email : envoi puis contrôle du code ====== */
      if ((url.pathname === '/otp/send' || url.pathname === '/otp/verify') && req.method === 'POST') return await otpRoutes(url.pathname, req, env, cors);
      if (url.pathname === '/gallery/order' && req.method === 'POST') {
        const { pw, ids } = await req.json();
        if (pw !== env.BARBER_PW) return reply({ error: 'unauthorized' }, 401, cors);
        const list = JSON.parse((await env.SUBS.get('gallery')) || '[]');
        const byId = {}; list.forEach(p => byId[p.id] = p);
        const ordered = ids.map(id => byId[id]).filter(Boolean);
        await env.SUBS.put('gallery', JSON.stringify(ordered));
        return reply({ photos: ordered }, 200, cors);
      }

      return reply({ error: 'not found' }, 404, cors);
    } catch (e) {
      return reply({ error: String((e && e.message) || e) }, 500, cors);
    }
  },

  /* ====== Tâches automatiques (déclenchées par le Cron Trigger, chaque minute) ====== */
  async scheduled(event, env, ctx) {
    // le Cron passe chaque minute (liste d'attente) ; les rappels gardent leur rythme de 10 min
    ctx.waitUntil(waitTick(env));
    if (Math.floor((event.scheduledTime || Date.now()) / 60e3) % 10 === 0) ctx.waitUntil(sendReminders(env));
  },
};

function reply(obj, status, cors) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors } });
}

/* ---------- Téléphone FR -> format international Brevo (33XXXXXXXXX, sans +) ---------- */
function normalizeFrPhone(raw) {
  let s = String(raw || '').replace(/[^\d+]/g, '');
  if (s.indexOf('+') > 0) s = s.replace(/\+/g, '');   // + uniquement en tête, sinon on nettoie
  if (s[0] === '+') s = s.slice(1);
  if (s.slice(0, 4) === '0033') s = '33' + s.slice(4);
  else if (s.slice(0, 2) === '33') { /* déjà international */ }
  else if (s[0] === '0') s = '33' + s.slice(1);       // 06... -> 336...
  if (!/^\d{10,15}$/.test(s)) return '';              // garde-fou format
  return s;
}

/* Garde la dernière raison de refus de Brevo (lue par /health).
   Au plus 1 écriture KV par heure, quel que soit l'envoi concerné : le 26-29/12/2026, deux erreurs
   qui alternaient toutes les 10 min ont épuisé le quota de 1 000 écritures/jour du compte. */
let lastErrAt = 0;
async function noteSendError(r, what, env) {
  try {
    if (Date.now() - lastErrAt < 3600e3) return;
    lastErrAt = Date.now();
    const prev = JSON.parse((await env.SUBS.get('smsErr')) || 'null');
    if (prev && Date.now() - prev.at < 3600e3) return;
    await env.SUBS.put('smsErr', JSON.stringify({ at: Date.now(), when: new Date().toISOString(), what, status: r.status, detail: r.detail }));
  } catch (e) {}
}
/* Plafond par heure. Si le quota d'écritures KV est épuisé, on compte en mémoire : un client ne doit
   jamais être bloqué parce qu'un compteur n'a pas pu être enregistré. */
const hits = new Map();
async function overLimit(env, k, max) {
  const m = hits.get(k), mem = m && m.until > Date.now() ? m.n : 0;
  const n = Math.max(mem, parseInt((await env.SUBS.get(k)) || '0', 10));
  if (n >= max) return true;
  if (hits.size > 5000) hits.clear();
  hits.set(k, { n: n + 1, until: Date.now() + 3600e3 });
  try { await env.SUBS.put(k, String(n + 1), { expirationTtl: 3600 }); } catch (e) {}
  return false;
}
// minutes restantes avant un créneau "aaaa-mm-jj_hh:mm", vues de Paris
function minutesUntil(key, now) {
  const us = key.indexOf('_');
  const date = key.slice(0, us), tp = key.slice(us + 1).split(':');
  return dayGap(now.date, date) * 1440 + (parseInt(tp[0], 10) * 60 + parseInt(tp[1], 10)) - now.minutes;
}
// nombre de jours entre deux dates ISO (aaaa-mm-jj)
function dayGap(isoA, isoB) {
  const a = isoA.split('-').map(Number), b = isoB.split('-').map(Number);
  return Math.round((Date.UTC(b[0], b[1] - 1, b[2]) - Date.UTC(a[0], a[1] - 1, a[2])) / 86400000);
}

/* ---------- Email de confirmation client (HTML) ---------- */
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function clientEmailHtml(b) {
  const name = esc(b.to_name || '');
  const service = esc(b.service || '');
  const price = esc(b.price || '');
  const date = esc(b.date || '');
  const slot = esc(b.slot || '');
  const manageUrl = b.manage_url ? esc(b.manage_url) : '';
  const oldDate = esc(b.old_date || '');
  const oldSlot = esc(b.old_slot || '');
  const isMod = !!(b.old_date && b.old_slot);
  const isReminder = !!b.reminder;
  const row = (label, value) => value
    ? `<tr><td style="padding:8px 0;color:#9b978c;font-size:13px;width:120px">${label}</td><td style="padding:8px 0;color:#1a1a1a;font-size:15px;font-weight:600">${value}</td></tr>`
    : '';
  const step = (n, txt) => `<tr>
    <td valign="top" style="padding:6px 10px 6px 0;width:22px;color:#9b8a5a;font-size:14px;font-weight:700">${n}.</td>
    <td valign="top" style="padding:6px 0;color:#333;font-size:14px;line-height:1.5">${txt}</td></tr>`;

  /* ----- Email d'ANNULATION (sans étapes d'accès ni bouton de gestion) ----- */
  if (b.cancelled) return `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#0a0a0a;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0a;padding:28px 0">
    <tr><td align="center">
      <table width="100%" cellpadding="0" cellspacing="0" style="max-width:460px;background:#ffffff;border-radius:12px;overflow:hidden;font-family:Arial,Helvetica,sans-serif">
        <tr><td style="background:#0a0a0a;padding:26px 30px;text-align:center">
          <div style="color:#cfc7b3;font-size:22px;letter-spacing:.18em;font-weight:700">BLADE SOCIETY</div>
          <div style="color:#7c776c;font-size:11px;letter-spacing:.22em;margin-top:5px">COIFFEUR · BARBIER</div>
        </td></tr>
        <tr><td style="padding:30px 30px 6px">
          <div style="display:inline-block;background:#fdecec;color:#b23b3b;font-size:13px;font-weight:700;padding:7px 14px;border-radius:20px">✕ Rendez-vous annulé</div>
          <p style="color:#1a1a1a;font-size:16px;margin:20px 0 4px">Bonjour ${name},</p>
          <p style="color:#555;font-size:14px;line-height:1.5;margin:0 0 14px">Votre rendez-vous a bien été annulé. Voici le créneau qui a été libéré&nbsp;:</p>
        </td></tr>
        <tr><td style="padding:0 30px">
          <table width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #eee;border-bottom:1px solid #eee">
            ${row('Prestation', service)}
            ${row('Date', date)}
            ${row('Heure', slot)}
          </table>
        </td></tr>
        <tr><td style="padding:22px 30px 6px">
          <p style="color:#555;font-size:14px;line-height:1.5;margin:0">Au plaisir de vous revoir chez Blade Society&nbsp;! Vous pouvez reprendre un rendez-vous quand vous le souhaitez.</p>
        </td></tr>
        <tr><td style="padding:18px 30px 26px" align="center">
          <a href="https://bladesociety.fr" style="display:inline-block;background:#0a0a0a;color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;padding:13px 24px;border-radius:8px">Reprendre un rendez-vous</a>
        </td></tr>
        <tr><td style="background:#f6f5f2;padding:16px 30px;text-align:center">
          <a href="https://bladesociety.fr" style="color:#9b8a5a;font-size:12px;text-decoration:none;letter-spacing:.04em">bladesociety.fr</a>
        </td></tr>
      </table>
    </td></tr>
  </table>
  </body></html>`;

  return `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#0a0a0a;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0a;padding:28px 0">
    <tr><td align="center">
      <table width="100%" cellpadding="0" cellspacing="0" style="max-width:460px;background:#ffffff;border-radius:12px;overflow:hidden;font-family:Arial,Helvetica,sans-serif">
        <tr><td style="background:#0a0a0a;padding:26px 30px;text-align:center">
          <div style="color:#cfc7b3;font-size:22px;letter-spacing:.18em;font-weight:700">BLADE SOCIETY</div>
          <div style="color:#7c776c;font-size:11px;letter-spacing:.22em;margin-top:5px">COIFFEUR · BARBIER</div>
        </td></tr>
        <tr><td style="padding:30px 30px 6px">
          <div style="display:inline-block;background:${(isMod || isReminder) ? '#fff4e6' : '#eef6ee'};color:${(isMod || isReminder) ? '#b26a00' : '#2e7d32'};font-size:13px;font-weight:700;padding:7px 14px;border-radius:20px">${isReminder ? '⏰ Rappel de rendez-vous' : isMod ? '✓ Rendez-vous modifié' : '✓ Rendez-vous confirmé'}</div>
          <p style="color:#1a1a1a;font-size:16px;margin:20px 0 4px">Bonjour ${name},</p>
          <p style="color:#555;font-size:14px;line-height:1.5;margin:0 0 ${isMod ? '8' : '14'}px">${isReminder ? (b.day_before ? 'Petit rappel&nbsp;: votre rendez-vous est demain&nbsp;:' : 'Petit rappel&nbsp;: votre rendez-vous est dans environ 4&nbsp;heures&nbsp;:') : isMod ? 'Votre rendez-vous a bien été déplacé. Voici votre nouveau créneau&nbsp;:' : 'Votre rendez-vous est bien enregistré. Voici le récapitulatif&nbsp;:'}</p>
          ${isMod ? `<p style="color:#999;font-size:13px;line-height:1.5;margin:0 0 14px">Ancien créneau&nbsp;: <span style="text-decoration:line-through">${oldDate} · ${oldSlot}</span></p>` : ''}
        </td></tr>
        <tr><td style="padding:0 30px">
          <table width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #eee;border-bottom:1px solid #eee">
            ${row('Prestation', service)}
            ${row('Tarif', price)}
            ${row('Date', date)}
            ${row('Heure', slot)}
          </table>
        </td></tr>
        <tr><td style="padding:22px 30px 0">
          <p style="color:#555;font-size:14px;line-height:1.5;margin:0">📍 44 Avenue Paul Kruger, 69100 Villeurbanne</p>
        </td></tr>
        <tr><td style="padding:18px 30px 6px">
          <table width="100%" cellpadding="0" cellspacing="0" style="background:#f6f5f2;border-left:3px solid #9b8a5a;border-radius:8px">
            <tr><td style="padding:18px 20px">
              <p style="color:#1a1a1a;font-size:15px;font-weight:700;margin:0 0 12px;text-align:center">✨ Salut, c'est Giovany de Blade Society ! ✨</p>
              <p style="color:#444;font-size:14px;line-height:1.5;margin:0 0 10px">📱 À partir de 10&nbsp;min avant l'heure de ton rendez-vous, tu pourras accéder au salon.</p>
              <p style="color:#444;font-size:14px;line-height:1.5;margin:0 0 8px">🧭 Tu devras suivre les étapes suivantes&nbsp;:</p>
              <table width="100%" cellpadding="0" cellspacing="0">
                ${step(1, '🚦 Rends-toi au niveau du feu rouge, devant le petit portillon gris.')}
                ${step(2, '📞 Interphone en recherchant «&nbsp;Blade Society&nbsp;».')}
                ${step(3, '🏢 Interphone à nouveau au bâtiment A, le premier bâtiment sur ta gauche.')}
                ${step(4, '🛗 Prends l\'ascenseur jusqu\'au 3ᵉ étage, puis ouvre la porte marron en face de toi.')}
                ${step(5, '💈 Le salon est le deuxième bureau à droite. Toque et entre dans le salon.')}
              </table>
              <p style="color:#1a1a1a;font-size:14px;margin:14px 0 0">Merci&nbsp;✌️</p>
            </td></tr>
          </table>
        </td></tr>
        <tr><td style="padding:12px 30px 0" align="center">
          <p style="color:#555;font-size:13px;line-height:1.5;margin:0">Un imprévu ou une question&nbsp;? Appelez Giovany au <a href="tel:+33644164499" style="color:#9b8a5a;font-weight:700;text-decoration:none">06&nbsp;44&nbsp;16&nbsp;44&nbsp;99</a></p>
        </td></tr>
        ${manageUrl ? `<tr><td style="padding:18px 30px 26px" align="center">
          <a href="${manageUrl}" style="display:inline-block;background:#0a0a0a;color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;padding:13px 24px;border-radius:8px">Gérer ou annuler mon rendez-vous</a>
          <p style="color:#999;font-size:12px;line-height:1.5;margin:10px 0 0">Un imprévu&nbsp;? Annule ou déplace ton rendez-vous en un clic, depuis n'importe quel appareil.</p>
        </td></tr>` : `<tr><td style="padding:16px 30px 24px">
          <p style="color:#888;font-size:13px;line-height:1.5;margin:0">Un imprévu&nbsp;? Tu peux annuler ton rendez-vous depuis le site, rubrique «&nbsp;Mes rendez-vous&nbsp;».</p>
        </td></tr>`}
        <tr><td style="background:#f6f5f2;padding:16px 30px;text-align:center">
          <a href="https://bladesociety.fr" style="color:#9b8a5a;font-size:12px;text-decoration:none;letter-spacing:.04em">bladesociety.fr</a>
        </td></tr>
      </table>
    </td></tr>
  </table>
  </body></html>`;
}

/* ---------- Email client : version TEXTE (multipart -> meilleure délivrabilité) ---------- */
function clientEmailText(b) {
  const name = b.to_name || '';
  const service = b.service || '';
  const price = b.price || '';
  const date = b.date || '';
  const slot = b.slot || '';
  const L = ['BLADE SOCIETY — Coiffeur · Barbier', ''];
  if (b.cancelled) {
    L.push('Bonjour ' + name + ',', 'Votre rendez-vous a bien été annulé.');
    if (service) L.push('Prestation : ' + service);
    if (date) L.push('Date : ' + date);
    if (slot) L.push('Heure : ' + slot);
    L.push('', 'Au plaisir de vous revoir. Reprenez rendez-vous quand vous voulez sur https://bladesociety.fr');
    return L.join('\n');
  }
  const isMod = b.old_date && b.old_slot;
  L.push('Bonjour ' + name + ',', b.reminder ? (b.day_before ? 'Petit rappel : votre rendez-vous est demain.' : 'Petit rappel : votre rendez-vous est dans environ 4 heures.') : isMod ? 'Votre rendez-vous a bien été modifié.' : 'Votre rendez-vous est confirmé.');
  if (isMod) L.push('Ancien créneau : ' + b.old_date + ' · ' + b.old_slot);
  if (service) L.push('Prestation : ' + service + (price ? ' (' + price + ')' : ''));
  if (date) L.push('Date : ' + date);
  if (slot) L.push('Heure : ' + slot);
  L.push('', 'Adresse : 44 Avenue Paul Kruger, 69100 Villeurbanne',
    'Accès (10 min avant) : feu rouge / portillon gris, interphone « Blade Society », bâtiment A, ascenseur 3e étage, porte marron, 2e bureau à droite.',
    'Un imprévu ou une question ? Appelez Giovany au 06 44 16 44 99.');
  if (b.manage_url) L.push('', 'Gérer, déplacer ou annuler votre rendez-vous : ' + b.manage_url);
  L.push('', 'À très vite, Giovany — Blade Society', 'https://bladesociety.fr');
  return L.join('\n');
}

/* ---------- Envoi Brevo (partagé : route /email + rappel planifié) ---------- */
function emailSubject(b) {
  if (b.reminder && b.day_before) return 'Rappel : votre rendez-vous demain à ' + b.slot + ' — Blade Society';
  if (b.reminder) return 'Rappel : votre rendez-vous dans 4h — Blade Society';
  if (b.cancelled) return 'Votre rendez-vous a été annulé — Blade Society';
  if (b.old_date && b.old_slot) return 'Votre rendez-vous a été modifié — Blade Society';
  return 'Votre rendez-vous chez Blade Society';
}
const sendBrevoEmail = (b, env) => postBrevoEmail({
  email: b.to_email, name: b.to_name, subject: emailSubject(b), html: clientEmailHtml(b), text: clientEmailText(b) }, env);
async function postBrevoEmail(m, env) {
  const name = String(m.name || '').trim();     // Brevo refuse un nom vide (400 « name is missing in to ») : sans nom, on ne l'envoie pas
  return fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json', 'accept': 'application/json' },
    body: JSON.stringify({
      sender: { name: env.SENDER_NAME || 'Blade Society', email: env.SENDER_EMAIL },
      to: [name ? { email: m.email, name } : { email: m.email }],
      subject: m.subject,
      htmlContent: m.html,
      textContent: m.text,
      replyTo: { email: env.SENDER_EMAIL, name: env.SENDER_NAME || 'Blade Society' },
    }),
  });
}

/* ---------- Rappel de RDV : date/heure FR + heure de Paris ---------- */
const DOW_FR = ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'];
const MON_FR = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
function prettyDateFR(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return DOW_FR[dt.getUTCDay()] + ' ' + d + ' ' + MON_FR[m - 1] + ' ' + y;
}
function frTimeFR(t) { const p = String(t).split(':'); return p[0] + 'h' + p[1]; }
function parisNow(at) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(at || new Date());
  const p = {}; for (const x of parts) p[x.type] = x.value;
  let hh = parseInt(p.hour, 10); if (hh === 24) hh = 0;
  return { date: p.year + '-' + p.month + '-' + p.day, minutes: hh * 60 + parseInt(p.minute, 10) };
}

/* ---------- Rappels automatiques : appelé par le Cron Trigger ---------- */
async function sendReminders(env) {
  if (!env.BREVO_API_KEY || !env.FIREBASE_DB_URL) return;
  let slots = {};
  try {
    const r = await fetch(env.FIREBASE_DB_URL.replace(/\/$/, '') + '/slots.json');
    slots = (await r.json()) || {};
  } catch (e) { return; }
  const contacts   = JSON.parse((await env.SUBS.get('contacts'))   || '{}');
  const reminded   = JSON.parse((await env.SUBS.get('reminded'))   || '{}');  // email ~4h avant
  const reminded24 = JSON.parse((await env.SUBS.get('reminded24')) || '{}');  // email ~24h avant
  const now = parisNow();
  const site = (env.SITE_URL || 'https://bladesociety.fr').replace(/\/$/, '') + '/';
  let changed = false, changed24 = false;
  const mails = [];
  for (const key in slots) {
    const sl = slots[key];
    if (!sl || sl.blocked) continue;
    const us = key.indexOf('_');
    if (us < 0) continue;
    const date = key.slice(0, us), time = key.slice(us + 1);
    const gap = dayGap(now.date, date);
    if (gap < 0 || gap > 1) continue;                      // seuls aujourd'hui et demain nous intéressent
    const tp = time.split(':');
    const apptMin = parseInt(tp[0], 10) * 60 + parseInt(tp[1], 10);
    const minsUntil = gap * 1440 + apptMin - now.minutes;  // minutes avant le RDV
    const c = contacts[key];
    if (!c) continue;

    if (!c.email || !env.SENDER_EMAIL) continue;
    // ~4h avant, et la veille (~24h). Un RDV pris à moins de 23h20 n'a que sa confirmation et le rappel des 4h.
    const h4 = minsUntil >= 230 && minsUntil <= 250 && !reminded[key];
    const h24 = minsUntil >= 1400 && minsUntil <= 1450 && !reminded24[key];
    if (!h4 && !h24) continue;
    if (h4) { reminded[key] = true; changed = true; } else { reminded24[key] = true; changed24 = true; }
    mails.push({
      to_email: c.email, to_name: c.name || sl.name || '',
      service: sl.service || '', price: sl.price || '',
      date: prettyDateFR(date), slot: frTimeFR(time), reminder: true, day_before: h24,
      manage_url: site + '?rdv=' + encodeURIComponent(key) + '&t=' + encodeURIComponent(sl.tok || '')
        + '&e=' + encodeURIComponent(c.email) + '&p=' + encodeURIComponent(c.phone || ''),
    });
  }
  for (const k in reminded) {                              // purge des clés passées
    const d = k.slice(0, k.indexOf('_'));
    if (d && d < now.date) { delete reminded[k]; changed = true; }
  }
  for (const k in reminded24) {
    const d = k.slice(0, k.indexOf('_'));
    if (d && d < now.date) { delete reminded24[k]; changed24 = true; }
  }
  // on note AVANT d'envoyer : si l'écriture échoue (quota), rien ne part et on réessaie au passage suivant,
  // sinon le client recevrait le même rappel toutes les 10 min
  if (changed)   await env.SUBS.put('reminded',   JSON.stringify(reminded));
  if (changed24) await env.SUBS.put('reminded24', JSON.stringify(reminded24));
  for (const b of mails) {
    try {
      const r = await sendBrevoEmail(b, env);
      if (!r.ok) await noteSendError({ status: r.status, detail: (await r.text().catch(() => '')).slice(0, 300) }, 'email de rappel', env);
    } catch (e) {}
  }
}

/* =====================================================================
   ESPACE BARBIER : mot de passe et session
   Le mot de passe n'est écrit nulle part dans le code (le dépôt et le site sont publics) :
   il vit dans la variable secrète PLANNING_PW (à défaut, BARBER_PW). Après connexion, le site
   ne garde qu'un jeton signé. Changer un des mots de passe déconnecte tous les appareils.
   ===================================================================== */
const SESSION_DAYS = 180;
const LOGIN_MAX_FAILS = 10;                 // essais ratés max par appareil (IP) / heure

const ALNUM = 'abcdefghjkmnpqrstuvwxyz23456789';     // sans caractères ambigus
async function sign(env, label, msg, len) {
  const secret = String(env.VAPID_PRIVATE || '');
  if (secret.length < 20) throw new Error('secret manquant');
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(label + '|' + msg)));
  let out = '';
  for (let i = 0; i < len; i++) out += ALNUM[h[i] % ALNUM.length];
  return out;
}
const sessionSig = (env, exp) => sign(env, 'session', exp + '|' + (env.PLANNING_PW || '') + '|' + (env.BARBER_PW || ''), 32);
async function makeSession(env) {
  const exp = Date.now() + SESSION_DAYS * 86400e3;
  return exp + '.' + await sessionSig(env, exp);
}
// accepte un mot de passe OU un jeton de session
async function isBarber(auth, env) {
  const a = String(auth || '');
  if (!a) return false;
  if ((env.PLANNING_PW && a === env.PLANNING_PW) || (env.BARBER_PW && a === env.BARBER_PW)) return true;
  const m = /^(\d{13})\.([a-z0-9]{32})$/.exec(a);
  return !!m && +m[1] > Date.now() && m[2] === await sessionSig(env, m[1]);
}

/* =====================================================================
   COMPTES CLIENTS (email + mot de passe)
   Création et mot de passe oublié : un code à 6 chiffres envoyé par email prouve l'adresse, puis le
   mot de passe est enregistré. Ensuite email + mot de passe suffisent, et on reste connecté un an.
   - KV "ac:<id>" = {first, last, phone, email, at, since} ; id = empreinte de l'email. Recopié dans
     les métadonnées : un seul appel "list" donne tous les comptes à Giovany.
     Effacé après 3 ans sans visite, ou à la demande depuis le site.
   - KV "ak:<id>" = empreinte du mot de passe. Le mot de passe ne quitte jamais le téléphone : le site
     envoie une clé dérivée (PBKDF2, 310 000 tours), que l'on signe encore ici avec le secret du Worker.
     Le calcul lourd est fait par le téléphone car le Worker gratuit est limité à 10 ms.
   - KV "ap:<id>" = appareils à notifier (3 max). o:1 = cet appareil accepte aussi les offres ;
     métadonnée {o} = nombre d'appareils qui les acceptent.
   - Le code n'est stocké nulle part : le site garde un « défi » signé que le serveur recalcule.
   ===================================================================== */
const AC_CODE_MIN  = 10;                    // validité d'un code (minutes)
const AC_TOKEN_MS  = 365 * 86400e3;         // durée de connexion
const AC_TTL_S     = 3 * 365 * 86400;       // conservation sans visite
const acMail = (v) => { const m = String(v || '').trim().toLowerCase(); return m.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m) ? m : ''; };
const acId   = (env, mail) => sign(env, 'ac', mail, 16);
async function acToken(env, id) { const exp = Date.now() + AC_TOKEN_MS; return exp + '.' + id + '.' + await sign(env, 'acs', id + '|' + exp, 32); }
async function acFrom(env, token) {          // jeton -> id du compte ('' si invalide)
  const m = /^(\d{13})\.([a-z0-9]{16})\.([a-z0-9]{32})$/.exec(String(token || ''));
  return m && +m[1] > Date.now() && m[3] === await sign(env, 'acs', m[2] + '|' + m[1], 32) ? m[2] : '';
}
const acChallenge = (env, id, code, exp, nonce) => sign(env, 'acc', [id, code, exp, nonce].join('|'), 32);
const acPut  = (env, id, a) => env.SUBS.put('ac:' + id, JSON.stringify(a), { expirationTtl: AC_TTL_S, metadata: a });
const acKey  = (k) => /^[0-9a-f]{64}$/.test(String(k || '')) ? String(k) : '';
const acPass = (env, id, key) => sign(env, 'acp', id + '|' + key, 32);
// droit de choisir un mot de passe : remis après un code correct, valable 15 min
async function acMayset(env, id) { const t = Date.now() + 15 * 60e3; return t + '.' + await sign(env, 'acm', id + '|' + t, 24); }
async function acMaysetOk(env, id, v) {
  const m = /^(\d{13})\.([a-z0-9]{24})$/.exec(String(v || ''));
  return !!m && +m[1] > Date.now() && m[2] === await sign(env, 'acm', id + '|' + m[1], 24);
}
async function acList(env) {                 // tous les comptes, pour Giovany
  const out = [];
  let cursor, reads = 0;
  for (let page = 0; page < 10; page++) {
    const r = await env.SUBS.list({ prefix: 'ac:', cursor });
    for (const k of r.keys) {
      // comptes créés avant le 30/12/2026 : pas encore de métadonnées
      const a = k.metadata || (reads++ < 25 ? JSON.parse((await env.SUBS.get(k.name)) || 'null') : null);
      if (a) out.push({ first: a.first, last: a.last, phone: a.phone, email: a.email, since: a.since || a.at || 0 });
    }
    if (r.list_complete !== false || !r.cursor) break;
    cursor = r.cursor;
  }
  return out;
}
async function extraGet(env) {               // {"aaaa-mm-jj": ["19:30"]}, jours passés retirés
  const map = JSON.parse((await env.SUBS.get('extra')) || '{}'), today = parisNow().date;
  for (const d in map) if (d < today) delete map[d];
  return map;
}
const acSubs = async (env, id) => JSON.parse((await env.SUBS.get('ap:' + id)) || '[]');
const acSubsPut = (env, id, l) => l.length ? env.SUBS.put('ap:' + id, JSON.stringify(l.slice(0, 3)), { expirationTtl: AC_TTL_S, metadata: { o: l.slice(0, 3).filter(x => x.o).length } }) : env.SUBS.delete('ap:' + id);
function cleanSub(s) {                       // abonnement de notification valide, ou null
  const k = (s && s.keys) || {};
  return s && isPushEndpoint(s.endpoint) && /^[\w-]{80,100}=*$/.test(k.p256dh || '') && /^[\w-]{20,30}=*$/.test(k.auth || '')
    ? { endpoint: s.endpoint, keys: { p256dh: k.p256dh, auth: k.auth } } : null;
}

function newCode() {
  const rnd = crypto.getRandomValues(new Uint32Array(3));
  return { code: String(100000 + rnd[0] % 900000), nonce: rnd[1].toString(36) + rnd[2].toString(36), exp: Date.now() + AC_CODE_MIN * 60e3 };
}
async function sendCodeMail(mail, code, why, env) {
  const r = await postBrevoEmail({ email: mail, name: '', subject: code + ' : ton code Blade Society',
    html: mailShell(`<p style="color:#555;font-size:15px;line-height:1.5;margin:0 0 14px;text-align:center">Voici ton code ${why}&nbsp;:</p>
          <p style="color:#1a1a1a;font-size:34px;letter-spacing:.2em;font-weight:700;margin:0 0 14px;text-align:center">${code}</p>
          <p style="color:#777;font-size:13px;line-height:1.5;margin:0;text-align:center">Valable ${AC_CODE_MIN} minutes. Si tu n'as rien demandé, ignore cet email.</p>`),
    text: 'Ton code Blade Society : ' + code + '\nValable ' + AC_CODE_MIN + " minutes. Si tu n'as rien demandé, ignore cet email." }, env);
  if (!r.ok) await noteSendError({ status: r.status, detail: (await r.text().catch(() => '')).slice(0, 300) }, 'email du code', env);
  return r;
}

/* Vérification avant une 1re réservation ou une inscription en liste d'attente : code par email.
   Rien n'est stocké (défi signé), donc ça marche même quand le quota d'écritures KV est épuisé. */
async function otpRoutes(path, req, env, cors) {
  const b = await req.json(), to = normalizeFrPhone(b.phone), mail = acMail(b.email);
  const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
  if (!to) return reply({ error: 'bad_phone' }, 400, cors);
  const id = mail ? await acId(env, mail) : '';
  const challenge = (code, exp, nonce) => sign(env, 'otpc', [id, to, code, exp, nonce].join('|'), 32);

  if (path === '/otp/send') {
    if (await overLimit(env, 'aci:' + ip, 10)) return reply({ error: 'too_many' }, 429, cors);
    // connecté avec cet email : il vient déjà de prouver qu'il le reçoit
    if (id && b.ac && await acFrom(env, b.ac) === id) return reply({ ok: true, skip: true, proof: await makeProof(env, to) }, 200, cors);
    if (await env.SUBS.get('verified:' + to)) return reply({ ok: true, skip: true }, 200, cors);
    // page encore en cache qui n'envoie pas l'email : elle laisse passer la réservation
    if (!mail || !env.BREVO_API_KEY || !env.SENDER_EMAIL) return reply({ error: 'email_required' }, 503, cors);
    if (await overLimit(env, 'ace:' + id, 5)) return reply({ error: 'too_many' }, 429, cors);
    const { code, nonce, exp } = newCode();
    const r = await sendCodeMail(mail, code, 'de confirmation', env);
    if (!r.ok) return reply({ error: 'mail_failed' }, 502, cors);
    return reply({ ok: true, sent: true, challenge: [exp, nonce, await challenge(code, exp, nonce)].join('.') }, 200, cors);
  }
  const code = String(b.code || '').replace(/\D/g, '');
  const m = /^(\d{13})\.([a-z0-9]{2,14})\.([a-z0-9]{32})$/.exec(String(b.challenge || ''));
  if (!mail || code.length !== 6 || !m) return reply({ error: 'bad_request' }, 400, cors);
  if (+m[1] < Date.now()) return reply({ error: 'expired' }, 400, cors);
  if (await overLimit(env, 'acf:' + m[2], 5)) return reply({ error: 'too_many_tries' }, 429, cors);
  if (m[3] !== await challenge(code, m[1], m[2])) return reply({ error: 'bad_code' }, 400, cors);
  try { await env.SUBS.put('verified:' + to, '1', { expirationTtl: OTP_VERIFIED_TTL_S }); } catch (e) {}   // la preuve signée suffit
  return reply({ ok: true, verified: true, proof: await makeProof(env, to) }, 200, cors);
}

async function accountRoutes(path, req, env, cors) {
  const b = await req.json();
  const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
  const count = async (k) => parseInt((await env.SUBS.get(k)) || '0', 10);
  const over = (k, max) => overLimit(env, k, max);

  /* --- envoi du code {email} --- */
  if (path === '/account/code') {
    const mail = acMail(b.email);
    if (!mail) return reply({ error: 'bad_email' }, 400, cors);
    if (!env.BREVO_API_KEY || !env.SENDER_EMAIL) return reply({ error: 'not configured' }, 503, cors);
    const id = await acId(env, mail);
    if (await over('aci:' + ip, 10) || await over('ace:' + id, 5)) return reply({ error: 'too_many' }, 429, cors);
    const { code, nonce, exp } = newCode();
    const r = await sendCodeMail(mail, code, { reset: 'pour choisir ton mot de passe', new: 'pour créer ton compte' }[b.why] || 'pour te connecter', env);
    if (!r.ok) return reply({ error: 'mail_failed' }, 502, cors);
    return reply({ ok: true, challenge: [exp, nonce, await acChallenge(env, id, code, exp, nonce)].join('.') }, 200, cors);
  }
  /* --- contrôle du code {email, code, challenge} -> jeton + compte s'il existe --- */
  if (path === '/account/verify') {
    const mail = acMail(b.email), code = String(b.code || '').replace(/\D/g, '');
    const m = /^(\d{13})\.([a-z0-9]{2,14})\.([a-z0-9]{32})$/.exec(String(b.challenge || ''));
    if (!mail || code.length !== 6 || !m) return reply({ error: 'bad_request' }, 400, cors);
    if (+m[1] < Date.now()) return reply({ error: 'expired' }, 400, cors);
    if (await count('acv:' + ip) >= 20 || await count('acf:' + m[2]) >= 5) return reply({ error: 'too_many' }, 429, cors);
    const id = await acId(env, mail);
    if (m[3] !== await acChallenge(env, id, code, m[1], m[2])) {
      await over('acv:' + ip, 20); await over('acf:' + m[2], 5);
      return reply({ error: 'bad_code' }, 400, cors);
    }
    return reply({ ok: true, token: await acToken(env, id), mayset: await acMayset(env, id), account: JSON.parse((await env.SUBS.get('ac:' + id)) || 'null') }, 200, cors);
  }
  /* --- connexion {email, key} : même réponse que l'email soit inconnu ou le mot de passe faux --- */
  if (path === '/account/login') {
    const mail = acMail(b.email), key = acKey(b.key);
    if (!mail || !key) return reply({ error: 'bad_request' }, 400, cors);
    const id = await acId(env, mail);
    if (await count('acl:' + ip) >= 20 || await count('acj:' + id) >= 10) return reply({ error: 'too_many' }, 429, cors);
    const saved = await env.SUBS.get('ak:' + id);
    const a = saved && saved === await acPass(env, id, key) ? JSON.parse((await env.SUBS.get('ac:' + id)) || 'null') : null;
    if (!a) {
      await over('acl:' + ip, 20); await over('acj:' + id, 10);
      return reply({ error: 'bad_login' }, 401, cors);
    }
    return reply({ ok: true, token: await acToken(env, id), account: a }, 200, cors);
  }

  /* --- le reste demande d'être connecté --- */
  const id = await acFrom(env, b.token);
  if (!id) return reply({ error: 'unauthorized' }, 401, cors);
  if (path === '/account/get') {
    const a = JSON.parse((await env.SUBS.get('ac:' + id)) || 'null');
    if (!a) return reply({ error: 'not found' }, 404, cors);
    if (Date.now() - (a.at || 0) > 30 * 86400e3) {     // repousse l'effacement
      a.since = a.since || a.at; a.at = Date.now();
      await acPut(env, id, a);
      const k = await env.SUBS.get('ak:' + id);
      if (k) await env.SUBS.put('ak:' + id, k, { expirationTtl: AC_TTL_S });
    }
    return reply({ ok: true, account: a }, 200, cors);
  }
  if (path === '/account/save') {
    const mail = acMail(b.email), tel = normalizeFrPhone(b.phone);
    const first = String(b.first || '').trim().slice(0, 30), last = String(b.last || '').trim().slice(0, 40);
    if (!mail || await acId(env, mail) !== id || !tel || first.length < 2 || last.length < 1) return reply({ error: 'bad_request' }, 400, cors);
    if (await over('acw:' + id, 20)) return reply({ error: 'too_many' }, 429, cors);
    if (b.key && (!acKey(b.key) || !(await acMaysetOk(env, id, b.mayset)))) return reply({ error: 'code_expired' }, 403, cors);
    const old = JSON.parse((await env.SUBS.get('ac:' + id)) || 'null');
    const a = { first, last, phone: tel.replace(/^33/, '0'), email: mail, at: Date.now(), since: (old && (old.since || old.at)) || Date.now() };
    await acPut(env, id, a);
    if (b.key) await env.SUBS.put('ak:' + id, await acPass(env, id, b.key), { expirationTtl: AC_TTL_S });
    return reply({ ok: true, account: a }, 200, cors);
  }
  if (path === '/account/push') {            // {sub, offers} active cet appareil ; {sub, off:true} le retire
    const sub = cleanSub(b.sub);
    if (!sub) return reply({ error: 'bad_request' }, 400, cors);
    if (await over('acw:' + id, 20)) return reply({ error: 'too_many' }, 429, cors);
    const list = (await acSubs(env, id)).filter(x => x.endpoint !== sub.endpoint);
    if (b.offers === true) sub.o = 1;
    await acSubsPut(env, id, b.off ? list : [sub].concat(list));
    return reply({ ok: true }, 200, cors);
  }
  if (path === '/account/delete') {
    await env.SUBS.delete('ac:' + id);
    await env.SUBS.delete('ap:' + id);
    await env.SUBS.delete('ak:' + id);
    return reply({ ok: true }, 200, cors);
  }
  return reply({ error: 'not found' }, 404, cors);
}

/* =====================================================================
   OFFRES DE GIOVANY (notification à tous les comptes qui l'acceptent)
   Le Worker gratuit est limité en appels : le site de Giovany envoie paquet par paquet en repassant
   le « cursor » reçu, jusqu'à done:true. Un paquet renvoyé deux fois remplace la même notification (tag).
   Seule écriture KV : "promos", le journal des 20 dernières offres (au début et à la fin).
   ===================================================================== */
const PROMO_BATCH = 10;                      // comptes par paquet (3 appareils max chacun)
async function promoReach(env) {             // nombre de clients qui recevront une offre
  let n = 0, cursor;
  for (let page = 0; page < 10; page++) {
    const r = await env.SUBS.list({ prefix: 'ap:', cursor });
    n += r.keys.filter(k => k.metadata && k.metadata.o).length;
    if (r.list_complete !== false || !r.cursor) break;
    cursor = r.cursor;
  }
  return n;
}
async function promoSend(b, env, cors) {
  const id = String(b.id || ''), title = String(b.title || '').trim().slice(0, 50), body = String(b.body || '').trim().slice(0, 160);
  if (!/^[a-z0-9]{6,20}$/.test(id) || title.length < 2 || body.length < 2) return reply({ error: 'bad_request' }, 400, cors);
  const log = async (sent) => {
    try {
      const l = JSON.parse((await env.SUBS.get('promos')) || '[]'), old = l.find(x => x.id === id);
      await env.SUBS.put('promos', JSON.stringify([{ id, title, body, at: (old && old.at) || Date.now(), sent }].concat(l.filter(x => x.id !== id)).slice(0, 20)));
    } catch (e) {}                           // le journal ne doit jamais bloquer l'envoi
  };
  const r = await env.SUBS.list({ prefix: 'ap:', limit: PROMO_BATCH, cursor: b.cursor ? String(b.cursor) : undefined });
  const payload = JSON.stringify({ title, body, url: '/#reserver', tag: 'offre-' + id });
  const res = await Promise.all(r.keys.filter(k => k.metadata && k.metadata.o).map(async (k) => {
    const ac = k.name.slice(3), gone = [];
    let ok = 0, subs = [];
    try {
      subs = await acSubs(env, ac);
      await Promise.all(subs.filter(x => x.o).map(async (x) => {
        try {
          const p = await sendPush(x, payload, env, 86400);       // téléphone éteint : gardée 24 h, pas plus
          if (p.ok) ok = 1; else if (p.status === 404 || p.status === 410) gone.push(x);
        } catch (e) {}
      }));
      const left = subs.filter(x => gone.indexOf(x) < 0);
      // plus aucun appareil : vidé puis effacé dans l'heure. L'effacer tout de suite décalerait la suite de la liste.
      if (gone.length && left.length) await acSubsPut(env, ac, left);
      else if (gone.length) await env.SUBS.put('ap:' + ac, '[]', { expirationTtl: 3600, metadata: { o: 0 } });
    } catch (e) {}
    return ok;
  }));
  const sent = res.reduce((a, x) => a + x, 0), done = r.list_complete !== false || !r.cursor;
  if (!b.cursor || done) await log((parseInt(b.sent, 10) || 0) + sent);
  return reply({ ok: true, sent, done, cursor: done ? '' : r.cursor }, 200, cors);
}

/* =====================================================================
   LISTE D'ATTENTE PAR JOUR
   - Un inscrit = une entrée KV "wl:<date>:<id>", tout est dans les métadonnées (un seul appel
     "list" lit la liste entière). L'entrée s'efface toute seule après la journée.
   - Un créneau libéré n'est pas rendu public : il est remplacé dans Firebase par une mise de
     côté (hold:true + blocked:true) qui porte l'état de la proposition (jusqu'à quand, qui a refusé).
     Cette mise de côté est signée : /slots est modifiable par tous, une fausse serait ignorée.
   - Les changements d'état passent par une suppression conditionnelle (ETag) : si deux
     personnes agissent au même instant, une seule gagne.
   - Le Cron (toutes les minutes) rouvre le créneau au public quand le délai est écoulé.
   ===================================================================== */
const WAIT_MAX_MSG     = 8;                 // propositions max par personne et par journée d'attente
const WAIT_MAX_PER_DAY = 40;                // inscrits max par jour
const WAIT_JOIN_PER_IP = 10;                // inscriptions max par appareil / heure
const WAIT_FREE_PER_IP = 10;                // libérations déclenchant des envois, par appareil / heure
const WAIT_BLAST_MAX   = 15;                // personnes prévenues d'un coup (limite d'appels du Worker gratuit)
const WAIT_PUSH_PER_IP = 10;                // activations de notifications max par appareil / heure
const WAIT_OFFER_MIN   = 15;                // minutes pendant lesquelles la place est réservée à la liste
const WAIT_MIN_LEAD    = 15;                // à moins de 15 min : trop tard pour proposer
const WAIT_DAY_START   = 8 * 60;            // pas d'envoi avant 8h…
const WAIT_DAY_END     = 22 * 60;           // … ni après 22h
const WAIT_GRACE_MS    = 30e3;              // tolérance avant de rouvrir au public

const isWaitHour = (now) => now.minutes >= WAIT_DAY_START && now.minutes < WAIT_DAY_END;
const partOk = (part, time) => part === 'am' ? parseInt(time, 10) < 14 : part === 'pm' ? parseInt(time, 10) >= 14 : true;
const cutKey = (key) => { const u = key.indexOf('_'); return { date: key.slice(0, u), time: key.slice(u + 1) }; };
const SLOT_KEY = /^\d{4}-\d{2}-\d{2}_\d{2}:\d{2}$/;

const waitId   = (env, date, tel) => sign(env, 'wait', date + '|' + tel, 10);
const waitWho  = (env, id) => sign(env, 'who', id, 10);          // empreinte publique d'un inscrit
const waitCode = (date, id) => date.slice(2).replace(/-/g, '') + id;
function parseWaitCode(code) {
  const m = /^(\d{2})(\d{2})(\d{2})([a-z0-9]{10})$/.exec(String(code || ''));
  return m ? { date: '20' + m[1] + '-' + m[2] + '-' + m[3], id: m[4] } : null;
}
async function waitGet(env, date, id) {
  const r = await env.SUBS.getWithMetadata('wl:' + date + ':' + id);
  return r && r.metadata ? { ...r.metadata, date, id, who: await waitWho(env, id) } : null;
}
const waitTtl = (date) => Math.max(0, dayGap(parisNow().date, date)) * 86400 + 30 * 3600;
async function waitPut(env, date, id, meta) {
  await env.SUBS.put('wl:' + date + ':' + id, '1', { metadata: meta, expirationTtl: waitTtl(date) });
}
async function waitRemove(env, date, id) {   // l'inscription et son éventuel abonnement aux notifications
  await env.SUBS.delete('wl:' + date + ':' + id);
  await env.SUBS.delete('wp:' + date + ':' + id);
}
async function waitList(env, date) {         // date vide = toutes les journées
  const r = await env.SUBS.list({ prefix: 'wl:' + (date ? date + ':' : '') });
  const out = [];
  for (const k of r.keys) {
    const p = k.name.split(':');
    if (k.metadata) out.push({ ...k.metadata, date: p[1], id: p[2], who: await waitWho(env, p[2]) });
  }
  return out.sort((a, b) => a.at - b.at);
}

/* ---- accès Firebase ---- */
const fbUrl = (env, key) => env.FIREBASE_DB_URL.replace(/\/$/, '') + '/slots/' + encodeURIComponent(key) + '.json';
async function slotGet(env, key) {
  const r = await fetch(fbUrl(env, key), { headers: { 'X-Firebase-ETag': 'true' } });
  if (!r.ok) throw new Error('firebase ' + r.status);
  return { slot: await r.json(), etag: r.headers.get('ETag') };
}
async function slotDelete(env, key, etag) {  // ne supprime que si rien n'a changé depuis la lecture
  const r = await fetch(fbUrl(env, key), { method: 'DELETE', headers: { 'if-match': etag } });
  return r.ok;
}
async function slotCreate(env, key, slot) {
  const r = await fetch(fbUrl(env, key), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(slot) });
  return r.ok;
}
async function slotsFrom(env, from, to) {
  const q = '?orderBy=' + encodeURIComponent('"$key"') + '&startAt=' + encodeURIComponent('"' + from + '"')
    + (to ? '&endAt=' + encodeURIComponent('"' + to + '"') : '');
  const r = await fetch(env.FIREBASE_DB_URL.replace(/\/$/, '') + '/slots.json' + q);
  if (!r.ok) throw new Error('firebase ' + r.status);
  return (await r.json()) || {};
}

/* ---- mise de côté signée ---- */
const holdSig = (env, key, h) => sign(env, 'hold', [key, h.st, h.who, h.until, h.tried].join('|'), 16);
async function makeHold(env, key, st, who, until, tried) {
  const h = { name: '', service: "Liste d'attente", serviceNo: 'W', blocked: true, hold: true, ts: Date.now(),
    st, who: who || '-', until: until || 0, tried: tried.join(',') || '-' };
  h.sig = await holdSig(env, key, h);
  return h;
}
const isHold = async (env, key, s) => !!(s && s.hold && s.sig) && s.sig === await holdSig(env, key, s);
const triedOf = (h) => (!h.tried || h.tried === '-') ? [] : String(h.tried).split(',');

/* Propose le créneau `key` (lu avec cet `etag`) à TOUS les inscrits disponibles en même temps
   (demande de Giovany, 28/12/2026) : le premier qui clique a la place. Elle reste réservée à la
   liste 15 min au plus, puis redevient libre pour tout le monde. Personne à prévenir -> libre aussitôt.
   `tried` = ceux qui ont déjà dit non ; `st` = état actuel si le créneau est déjà mis de côté. */
async function offerNext(env, key, etag, tried, st) {
  const { date, time } = cutKey(key);
  const now = parisNow(), mins = minutesUntil(key, now);
  const free = async (tag) => { await slotDelete(env, key, tag); return { ok: true, held: false }; };
  if (mins < WAIT_MIN_LEAD || !env.SENDER_EMAIL || !env.BREVO_API_KEY) return free(etag);
  const picks = (await waitList(env, date))
    .filter(e => partOk(e.part, time) && tried.indexOf(e.who) < 0 && (e.sms || 0) < WAIT_MAX_MSG).slice(0, WAIT_BLAST_MAX);
  if (!picks.length) return free(etag);

  const night = !isWaitHour(now);                               // la nuit : on garde, on proposera à 8h
  if (night && st === 'wait') return { ok: true, held: true };
  const until = night ? 0 : Date.now() + Math.min(WAIT_OFFER_MIN, mins - 5) * 60e3;
  const hold = await makeHold(env, key, night ? 'wait' : 'all', '', until, tried);
  if (!(await slotDelete(env, key, etag))) return { ok: false, held: true };     // quelqu'un a agi avant nous
  if (!(await slotCreate(env, key, hold))) return { ok: false, held: false };
  if (night) return { ok: true, held: true };

  const sent = await Promise.all(picks.map(async (e) => {
    try {
      const cur = await waitGet(env, date, e.id);               // retiré entre-temps ? on ne le recrée pas
      if (!cur) return false;
      const { date: _d, id: _i, who: _w, ...meta } = cur;
      await waitPut(env, date, e.id, { ...meta, sms: (cur.sms || 0) + 1 });
    } catch (err) {}                                            // quota KV épuisé : on prévient quand même
    return waitNotify(env, e, date, time, now.date);
  }));
  const n = sent.filter(Boolean).length;
  if (n) return { ok: true, held: true, notified: n };
  return free((await slotGet(env, key)).etag);                  // aucun message parti : libre pour tous
}

/* Prévient une personne : email + notification sur ses appareils si elle l'a activée. Aucun SMS.
   Il suffit que l'un des deux parte. */
async function waitNotify(env, e, date, time, todayIso) {
  const path = '/?w=' + waitCode(date, e.id);
  const url = (env.SITE_URL || 'https://bladesociety.fr').replace(/\/$/, '') + path;
  const heure = frTimeFR(time).replace(/h00$/, 'h');
  const jour = date === todayIso ? "aujourd'hui" : prettyDateFR(date).replace(/ \d{4}$/, '').toLowerCase();
  const titre = e.first ? e.first + ", une place s'est libérée à " + heure : "Une place s'est libérée à " + heure;
  const mail = async () => {
    try {
      const r = await postBrevoEmail({ email: e.email, name: e.name, subject: titre + ' (' + jour + ')', html: waitEmailHtml(e, jour, heure, url),
        text: ['BLADE SOCIETY', '', 'Salut' + (e.first ? ' ' + e.first : '') + ',', "Une place s'est libérée " + jour + ' à ' + heure + '. Est-ce que tu la veux ?',
          'Premier arrivé, premier servi.', '', 'Prendre la place : ' + url].join('\n') }, env);
      if (!r.ok) await noteSendError({ status: r.status, detail: (await r.text().catch(() => '')).slice(0, 300) }, "email liste d'attente", env);
      return r.ok;
    } catch (err) { return false; }
  };
  const push = async () => {
    try {
      const k = 'wp:' + date + ':' + e.id, one = JSON.parse((await env.SUBS.get(k)) || 'null');
      const subs = e.ac ? await acSubs(env, e.ac) : [];
      if (one && !subs.some(x => x.endpoint === one.endpoint)) subs.unshift(one);
      const payload = JSON.stringify({ title: titre, body: jour[0].toUpperCase() + jour.slice(1) + '. Est-ce que tu la veux ?\nPremier arrivé, premier servi.', url: path });
      let ok = false;
      for (const sub of subs.slice(0, 2)) {                     // 2 appareils max : limite d'appels du Worker
        const r = await sendPush(sub, payload, env, WAIT_OFFER_MIN * 60);
        if (r.ok) ok = true;
        else if (r.status === 404 || r.status === 410) {        // abonnement expiré
          if (one && one.endpoint === sub.endpoint) await env.SUBS.delete(k);
          else await acSubsPut(env, e.ac, subs.filter(x => x !== sub && x !== one));
        }
      }
      return ok;
    } catch (err) { return false; }
  };
  const sent = await Promise.all([mail(), push()]);
  return sent[0] || sent[1];
}
/* habillage commun des petits emails (liste d'attente, code de connexion) */
const mailShell = (inner) => `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#0a0a0a;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0a;padding:28px 0">
    <tr><td align="center">
      <table width="100%" cellpadding="0" cellspacing="0" style="max-width:460px;background:#ffffff;border-radius:12px;overflow:hidden;font-family:Arial,Helvetica,sans-serif">
        <tr><td style="background:#0a0a0a;padding:26px 30px;text-align:center">
          <div style="color:#cfc7b3;font-size:22px;letter-spacing:.18em;font-weight:700">BLADE SOCIETY</div>
          <div style="color:#7c776c;font-size:11px;letter-spacing:.22em;margin-top:5px">COIFFEUR · BARBIER</div>
        </td></tr>
        <tr><td style="padding:30px 30px 28px">${inner}</td></tr>
      </table>
    </td></tr>
  </table>
  </body></html>`;
function waitEmailHtml(e, jour, heure, url) {
  return mailShell(`
          <p style="color:#1a1a1a;font-size:16px;margin:0 0 10px">Salut${e.first ? ' ' + esc(e.first) : ''},</p>
          <p style="color:#555;font-size:15px;line-height:1.5;margin:0 0 14px">Une place s'est libérée&nbsp;:</p>
          <p style="color:#1a1a1a;font-size:22px;line-height:1.3;font-weight:700;margin:0 0 6px">${esc(jour)} à ${esc(heure)}</p>
          <p style="color:#555;font-size:14px;margin:0 0 16px">${esc(e.service || '')}${e.price ? ' · ' + esc(e.price) : ''}</p>
          <p style="color:#1a1a1a;font-size:15px;font-weight:700;margin:0 0 22px">Est-ce que tu la veux&nbsp;? Premier arrivé, premier servi.</p>
          <p style="text-align:center;margin:0"><a href="${esc(url)}" style="display:inline-block;background:#0a0a0a;color:#ffffff;text-decoration:none;font-size:15px;font-weight:700;padding:15px 28px;border-radius:8px">Voir et prendre la place</a></p>
          <p style="color:#777;font-size:13px;line-height:1.5;margin:14px 0 0;text-align:center">Pas disponible&nbsp;? Tu n'as rien à faire, tu restes sur la liste.</p>`);
}

/* Passage du Cron : fait avancer les créneaux mis de côté. */
async function waitTick(env) {
  if (!env.FIREBASE_DB_URL) return;
  const now = parisNow();
  const slots = await slotsFrom(env, now.date);
  let done = 0;
  for (const key in slots) {
    if (!slots[key] || !slots[key].hold || done >= 3) continue;      // 3 par passage : limite d'appels du Worker
    if (slots[key].st === 'wait' && !isWaitHour(now)) continue;
    if (slots[key].st !== 'wait' && slots[key].until + WAIT_GRACE_MS > Date.now()) continue;
    const { slot, etag } = await slotGet(env, key);                  // relu avec son ETag
    if (!(await isHold(env, key, slot)) || slot.until !== slots[key].until) continue;
    done++;
    await waitAdvance(env, key, slot, etag);
    if (slot.st === 'wait') break;                                   // une vague d'envois par minute
  }
}
async function waitAdvance(env, key, slot, etag) {
  if (slot.st !== 'wait') return slotDelete(env, key, etag);         // tout le monde a été prévenu : on rouvre au public
  return offerNext(env, key, etag, triedOf(slot), slot.st);
}
const holdFor = (s, e, key) => s.st === 'all' && partOk(e.part, cutKey(key).time) && triedOf(s).indexOf(e.who) < 0;
// la proposition en cours pour cette personne (ou null)
async function waitOfferFor(env, e) {
  const day = await slotsFrom(env, e.date + '_', e.date + '_~');
  const now = parisNow();
  for (const key of Object.keys(day).sort()) {
    const s = day[key];
    if (s.hold && holdFor(s, e, key) && minutesUntil(key, now) > 0 && await isHold(env, key, s)) return { key, hold: s };
  }
  return null;
}
// « Non merci » : on ne lui repropose pas ; si plus personne n'est intéressé, le créneau est rouvert tout de suite
async function waitDecline(env, e, key) {
  const { slot, etag } = await slotGet(env, key);
  if (!slot || !(await isHold(env, key, slot)) || !holdFor(slot, e, key)) return;
  const tried = triedOf(slot).concat([e.who]);
  const left = (await waitList(env, e.date)).some(x => partOk(x.part, cutKey(key).time) && tried.indexOf(x.who) < 0);
  const hold = await makeHold(env, key, 'all', '', slot.until, tried);
  if (await slotDelete(env, key, etag) && left) await slotCreate(env, key, hold);
}

// uniquement les vrais services de notification (Google, Apple, Mozilla, Microsoft)
function isPushEndpoint(u) {
  try {
    const x = new URL(String(u));
    return x.protocol === 'https:' && String(u).length < 1000
      && /(^fcm\.googleapis\.com|\.push\.apple\.com|\.push\.services\.mozilla\.com|\.notify\.windows\.com)$/.test(x.hostname);
  } catch (e) { return false; }
}

async function waitRoutes(path, req, env, ctx, cors) {
  const b = await req.json();
  const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
  const over = (prefix, max) => overLimit(env, prefix + ip, max);

  /* --- inscription {date, name, phone, email, serviceNo, service, price, part, proof, first, ac} --- */
  if (path === '/wait/join') {
    const date = String(b.date || ''), tel = normalizeFrPhone(b.phone);
    const name = String(b.name || '').trim().slice(0, 50), email = String(b.email || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || dayGap(parisNow().date, date) < 0 || dayGap(parisNow().date, date) > 400) return reply({ error: 'bad_date' }, 400, cors);
    if (!tel || name.length < 2 || email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return reply({ error: 'bad_request' }, 400, cors);
    if (!(await proofOk(env, tel, b.proof)) && !(await env.SUBS.get('verified:' + tel))) return reply({ error: 'not_verified' }, 403, cors);
    if (await over('wj:', WAIT_JOIN_PER_IP)) return reply({ error: 'too_many' }, 429, cors);
    const id = await waitId(env, date, tel);
    const old = await waitGet(env, date, id);
    const list = await waitList(env, date);
    if (!old && list.length >= WAIT_MAX_PER_DAY) return reply({ error: 'full' }, 409, cors);
    const at = old ? old.at : Date.now();                            // se réinscrire ne fait pas perdre sa place
    await waitPut(env, date, id, {
      name, tel, email, at, sms: old ? (old.sms || 0) : 0,
      first: String(b.first || '').trim().slice(0, 30), ac: await acFrom(env, b.ac),
      part: ['am', 'pm'].indexOf(b.part) >= 0 ? b.part : 'all',
      no: String(b.serviceNo || '').slice(0, 4), service: String(b.service || '').slice(0, 60), price: String(b.price || '').slice(0, 12),
    });
    return reply({ ok: true, code: waitCode(date, id), position: list.filter(e => e.id !== id && e.at < at).length + 1 }, 200, cors);
  }

  /* --- liste complète, pour le planning de Giovany --- */
  if (path === '/wait/list') {
    if (!(await isBarber(b.pw, env))) return reply({ error: 'unauthorized' }, 401, cors);
    const today = parisNow().date;
    const list = (await waitList(env, '')).filter(e => e.date >= today).map(e => ({
      code: waitCode(e.date, e.id), who: e.who, date: e.date, name: e.name, phone: e.tel.replace(/^33/, '0'),
      service: e.service, part: e.part, at: e.at,
    }));
    return reply({ ok: true, list }, 200, cors);
  }

  /* --- libération d'un créneau {key, tok, offer} : remplace la suppression directe dans Firebase.
     {open:true} (Giovany) = créneau tout neuf qu'il vient d'ajouter : proposé d'abord aux inscrits --- */
  if (path === '/wait/release') {
    const key = String(b.key || '');
    if (!SLOT_KEY.test(key)) return reply({ error: 'bad_key' }, 400, cors);
    const barber = await isBarber(b.pw, env);
    const { slot, etag } = await slotGet(env, key);
    if (!slot && !(barber && b.open)) return reply({ ok: true, held: false }, 200, cors);
    if (slot && b.open) return reply({ ok: true, held: !!slot.hold }, 200, cors);
    if (!barber && (slot.blocked || (slot.tok && slot.tok !== b.tok))) return reply({ error: 'unauthorized' }, 401, cors);
    if (b.offer === false || (!barber && await over('wf:', WAIT_FREE_PER_IP))) {
      return reply({ ok: await slotDelete(env, key, etag), held: false }, 200, cors);
    }
    return reply(await offerNext(env, key, etag, [], ''), 200, cors);
  }

  /* --- actions d'un inscrit, identifié par le code de son lien --- */
  const c = parseWaitCode(b.code);
  if (!c) return reply({ error: 'bad_code' }, 400, cors);
  /* notifications sur l'appareil de l'inscrit {code, sub}. L'inscription n'est pas relue : elle vient
     d'être écrite et le KV peut encore répondre « absente ». Un code inconnu ne sert à rien. */
  if (path === '/wait/push') {
    const sub = cleanSub(b.sub);
    if (!sub || dayGap(parisNow().date, c.date) < 0 || dayGap(parisNow().date, c.date) > 400) return reply({ error: 'bad_request' }, 400, cors);
    if (await over('wq:', WAIT_PUSH_PER_IP)) return reply({ error: 'too_many' }, 429, cors);
    await env.SUBS.put('wp:' + c.date + ':' + c.id, JSON.stringify(sub), { expirationTtl: waitTtl(c.date) });
    return reply({ ok: true }, 200, cors);
  }
  const e = await waitGet(env, c.date, c.id);
  if (!e) return reply({ error: 'gone' }, 404, cors);

  if (path === '/wait/info') {
    const o = await waitOfferFor(env, e);
    return reply({ ok: true, date: e.date, part: e.part, service: e.service, price: e.price,
      offer: o ? { key: o.key, all: o.hold.st === 'all', until: o.hold.until } : null }, 200, cors);
  }
  if (path === '/wait/decline') {
    if (SLOT_KEY.test(String(b.key || ''))) await waitDecline(env, e, b.key);
    return reply({ ok: true }, 200, cors);
  }
  if (path === '/wait/leave') {
    const o = await waitOfferFor(env, e);
    await waitRemove(env, e.date, e.id);
    if (o) await waitDecline(env, e, o.key);
    return reply({ ok: true }, 200, cors);
  }
  if (path === '/wait/accept') {
    const key = String(b.key || '');
    if (!SLOT_KEY.test(key) || cutKey(key).date !== e.date) return reply({ error: 'bad_key' }, 400, cors);
    const tok = await sign(env, 'tok', key + '|' + e.id + '|' + Date.now(), 10);
    const booking = { name: e.name, service: e.service || 'Rendez-vous', serviceNo: e.no, price: e.price, ts: Date.now(), tok };
    let won = false;
    for (let i = 0; i < 3 && !won; i++) {                            // un « Non merci » au même instant réécrit la mise de côté : on relit
      if (i) await new Promise(r => setTimeout(r, 350));
      const { slot, etag } = await slotGet(env, key);
      if (!slot) continue;
      if (minutesUntil(key, parisNow()) <= 0 || !(await isHold(env, key, slot)) || !holdFor(slot, e, key)) break;
      won = await slotDelete(env, key, etag) && await slotCreate(env, key, booking);
    }
    if (!won) return reply({ error: 'too_late' }, 409, cors);

    // rendez-vous pris : la suite ne doit jamais faire échouer la réponse
    const phone = e.tel.replace(/^33/, '0'), { date, time } = cutKey(key);
    const after = async () => {
      const safe = async (f) => { try { await f(); } catch (err) {} };
      await safe(() => saveContactKV(env, key, { phone, name: e.name, email: e.email }));
      await safe(() => waitRemove(env, e.date, e.id));
      await safe(() => logHistoryKV(env, { type: 'created', source: 'waitlist', key, name: e.name, phone, service: e.service, price: e.price }));
      const site = (env.SITE_URL || 'https://bladesociety.fr').replace(/\/$/, '') + '/';
      const q = encodeURIComponent;
      if (env.SENDER_EMAIL) await safe(() => sendBrevoEmail({
        to_email: e.email, to_name: e.name, service: e.service, price: e.price, date: prettyDateFR(date), slot: frTimeFR(time),
        manage_url: site + '?rdv=' + q(key) + '&t=' + q(tok) + '&e=' + q(e.email) + '&p=' + q(phone),
      }, env));
      await safe(() => pushToBarber(env, "Blade Society — créneau repris (liste d'attente)",
        prettyDateFR(date) + ' à ' + time + ' · ' + (e.service || 'RDV') + '\n' + e.name));
    };
    ctx.waitUntil(after());
    return reply({ ok: true, booking: { key, tok, date, time, name: e.name, email: e.email, phone, service: e.service, serviceNo: e.no, price: e.price } }, 200, cors);
  }
  return reply({ error: 'not found' }, 404, cors);
}

/* Preuve de vérification remise au site après un code correct (valable 15 min) :
   évite de relire dans le KV un numéro qui vient tout juste d'y être écrit. */
async function makeProof(env, tel) { const t = Date.now() + 15 * 60e3; return t + '.' + await sign(env, 'proof', tel + '|' + t, 24); }
async function proofOk(env, tel, proof) {
  const m = /^(\d{13})\.([a-z0-9]{24})$/.exec(String(proof || ''));
  return !!m && +m[1] > Date.now() && m[2] === await sign(env, 'proof', tel + '|' + m[1], 24);
}

/* ---------- écritures partagées (routes du site + liste d'attente) ---------- */
async function saveContactKV(env, key, c) {
  const map = JSON.parse((await env.SUBS.get('contacts')) || '{}');
  map[key] = { phone: c.phone || '', name: c.name || '', email: c.email || '' };
  await env.SUBS.put('contacts', JSON.stringify(map));
}
async function logHistoryKV(env, b) {
  const cut = (k) => { const s = String(k || ''); return s.indexOf('_') > 0 ? cutKey(s) : { date: '', time: '' }; };
  const cur = cut(b.key), old = cut(b.oldKey);
  const arr = JSON.parse((await env.SUBS.get('history')) || '[]');
  arr.push({
    at: Date.now(), type: b.type,
    source: ['barber', 'waitlist'].indexOf(b.source) >= 0 ? b.source : 'client',
    date: cur.date, time: cur.time,
    name: String(b.name || '').slice(0, 60), service: String(b.service || '').slice(0, 60), price: String(b.price || '').slice(0, 20), phone: normalizeFrPhone(b.phone),
    oldDate: old.date, oldTime: old.time,
  });
  await env.SUBS.put('history', JSON.stringify(arr.slice(-1000)));       // borne la taille du journal
}
async function pushToBarber(env, title, body, url) {
  const raw = await env.SUBS.get('barber');
  if (!raw) return null;
  const res = await sendPush(JSON.parse(raw), JSON.stringify({ title, body, url: url || '/#planning' }), env);
  if (res.status === 404 || res.status === 410) await env.SUBS.delete('barber');   // abonnement expiré
  return res;
}

/* ---------- Cloudinary (upload signé : le secret reste dans le Worker) ---------- */
async function sha1hex(str) {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function cloudinaryUpload(fileDataUri, env) {
  const ts = Math.floor(Date.now() / 1000);
  const folder = 'blade-society';
  const signature = await sha1hex(`folder=${folder}&timestamp=${ts}` + env.CLOUDINARY_SECRET);
  const form = new FormData();
  form.append('file', fileDataUri);            // data:image/...;base64,... (accepté par Cloudinary)
  form.append('api_key', env.CLOUDINARY_KEY);
  form.append('timestamp', String(ts));
  form.append('folder', folder);
  form.append('signature', signature);
  const r = await fetch(`https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD}/image/upload`, { method: 'POST', body: form });
  try { return await r.json(); } catch (e) { return null; }
}
async function cloudinaryDestroy(publicId, env) {
  try {
    const ts = Math.floor(Date.now() / 1000);
    const signature = await sha1hex(`public_id=${publicId}&timestamp=${ts}` + env.CLOUDINARY_SECRET);
    const form = new FormData();
    form.append('public_id', publicId);
    form.append('api_key', env.CLOUDINARY_KEY);
    form.append('timestamp', String(ts));
    form.append('signature', signature);
    await fetch(`https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD}/image/destroy`, { method: 'POST', body: form });
  } catch (e) {}
}

/* ---------- utilitaires base64url / bytes ---------- */
function b64uDec(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  s += '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(s);
  const a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  return a;
}
function b64uEnc(buf) {
  const a = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function concat(...arrs) {
  let len = 0; for (const a of arrs) len += a.length;
  const out = new Uint8Array(len); let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}

async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8);
  return new Uint8Array(bits);
}

/* ---------- VAPID JWT (ES256) ---------- */
const jwtCache = new Map();                  // une signature par service et par heure (15 envois d'un coup)
async function vapidJWT(aud, env) {
  const hit = jwtCache.get(aud);
  if (hit && hit.pub === env.VAPID_PUBLIC && hit.until > Date.now()) return hit.jwt;
  const header = { typ: 'JWT', alg: 'ES256' };
  const now = Math.floor(Date.now() / 1000);
  const payload = { aud, exp: now + 12 * 60 * 60, sub: env.VAPID_SUBJECT || 'mailto:contact@bladesociety.fr' };
  const enc = (o) => b64uEnc(new TextEncoder().encode(JSON.stringify(o)));
  const signingInput = enc(header) + '.' + enc(payload);

  const pub = b64uDec(env.VAPID_PUBLIC); // 0x04 || X(32) || Y(32)
  const jwk = {
    kty: 'EC', crv: 'P-256', ext: true,
    x: b64uEnc(pub.slice(1, 33)),
    y: b64uEnc(pub.slice(33, 65)),
    d: env.VAPID_PRIVATE,
  };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(signingInput));
  const jwt = signingInput + '.' + b64uEnc(sig);
  jwtCache.set(aud, { jwt, pub: env.VAPID_PUBLIC, until: Date.now() + 3600e3 });
  return jwt;
}

/* ---------- chiffrement aes128gcm (RFC 8291) + envoi ---------- */
async function sendPush(sub, payloadStr, env, ttl) {
  const ua_public = b64uDec(sub.keys.p256dh); // 65
  const auth = b64uDec(sub.keys.auth);        // 16
  const payload = new TextEncoder().encode(payloadStr);

  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const as_public = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey)); // 65
  const uaKey = await crypto.subtle.importKey('raw', ua_public, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256)); // 32

  const keyInfo = concat(new TextEncoder().encode('WebPush: info\0'), ua_public, as_public);
  const ikm = await hkdf(auth, ecdh, keyInfo, 32);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, new TextEncoder().encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, new TextEncoder().encode('Content-Encoding: nonce\0'), 12);

  const plaintext = concat(payload, new Uint8Array([2])); // délimiteur dernier enregistrement
  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, plaintext));

  const rs = 4096;
  const header = new Uint8Array(16 + 4 + 1 + 65);
  header.set(salt, 0);
  header[16] = (rs >>> 24) & 255; header[17] = (rs >>> 16) & 255; header[18] = (rs >>> 8) & 255; header[19] = rs & 255;
  header[20] = 65;
  header.set(as_public, 21);
  const bodyBytes = concat(header, ct);

  const aud = new URL(sub.endpoint).origin;
  const jwt = await vapidJWT(aud, env);

  return fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      'TTL': String(ttl || 2419200),
      'Urgency': 'high',                       // livraison prioritaire (réduit le délai iOS)
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      'Authorization': 'vapid t=' + jwt + ', k=' + env.VAPID_PUBLIC,
    },
    body: bodyBytes,
  });
}
