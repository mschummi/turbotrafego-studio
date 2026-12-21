// TurboTráfego Studio, ligação ao Canva (Canva Connect API)
// Cloudflare Worker. Precisa de:
//   Variáveis: CANVA_CLIENT_ID, REDIRECT_URI, ALLOWED_ORIGIN (ex: https://mschummi.github.io)
//   Segredo:   CANVA_CLIENT_SECRET   (colocado por ti em Settings > Variables and Secrets)
//   KV:        CANVA_KV              (namespace ligado ao Worker)

const AUTH_URL = 'https://www.canva.com/api/oauth/authorize';
const API = 'https://api.canva.com/rest/v1';
const SCOPES = 'design:content:write design:content:read design:meta:read asset:read asset:write profile:read';

const enc = new TextEncoder();
function rand(n) {
  const b = new Uint8Array(n); crypto.getRandomValues(b);
  return b64url(b);
}
function b64url(buf) {
  let s = ''; new Uint8Array(buf).forEach(c => s += String.fromCharCode(c));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64std(buf) { let s = ''; new Uint8Array(buf).forEach(c => s += String.fromCharCode(c)); return btoa(s); }
async function sha256(t) { return crypto.subtle.digest('SHA-256', enc.encode(t)); }
function corsHeaders(env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,X-Title,X-Sid',
    'Access-Control-Max-Age': '86400'
  };
}
function json(env, data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders(env) } });
}
function validSid(sid) { return typeof sid === 'string' && /^[A-Za-z0-9_-]{32,80}$/.test(sid); }
function basicAuth(env) { return 'Basic ' + btoa(`${env.CANVA_CLIENT_ID}:${env.CANVA_CLIENT_SECRET}`); }

async function tokenRequest(env, params) {
  const r = await fetch(`${API}/oauth/token`, {
    method: 'POST',
    headers: { 'Authorization': basicAuth(env), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error_description || d.message || ('Canva token ' + r.status));
  return d;
}
async function saveTokens(env, sid, d) {
  await env.CANVA_KV.put('tok:' + sid, JSON.stringify({
    access: d.access_token, refresh: d.refresh_token,
    exp: Date.now() + (d.expires_in || 3600) * 1000 - 60000
  }), { expirationTtl: 60 * 60 * 24 * 90 });
}
async function getAccess(env, sid) {
  const raw = await env.CANVA_KV.get('tok:' + sid);
  if (!raw) return null;
  const t = JSON.parse(raw);
  if (Date.now() < t.exp) return t.access;
  // cada refresh token só serve uma vez: guardar logo o novo
  const d = await tokenRequest(env, { grant_type: 'refresh_token', refresh_token: t.refresh });
  await saveTokens(env, sid, d);
  return d.access_token;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders(env) });

    try {
      // 1. Começar o login no Canva
      if (url.pathname === '/canva/login') {
        const sid = url.searchParams.get('sid');
        const ret = url.searchParams.get('return') || env.ALLOWED_ORIGIN;
        if (!validSid(sid)) return new Response('sid inválido', { status: 400 });
        if (!ret.startsWith(env.ALLOWED_ORIGIN + '/') && ret !== env.ALLOWED_ORIGIN) return new Response('return inválido', { status: 400 });
        const verifier = rand(48);
        const challenge = b64url(await sha256(verifier));
        const state = rand(24);
        await env.CANVA_KV.put('st:' + state, JSON.stringify({ sid, verifier, ret }), { expirationTtl: 600 });
        const q = new URLSearchParams({
          code_challenge: challenge, code_challenge_method: 'S256', scope: SCOPES,
          response_type: 'code', client_id: env.CANVA_CLIENT_ID, state, redirect_uri: env.REDIRECT_URI
        });
        return Response.redirect(`${AUTH_URL}?${q}`, 302);
      }

      // 2. Regresso do Canva
      if (url.pathname === '/canva/callback') {
        const state = url.searchParams.get('state') || '';
        const raw = await env.CANVA_KV.get('st:' + state);
        if (!raw) return new Response('Pedido expirado ou inválido. Volta ao Studio e liga outra vez.', { status: 400 });
        await env.CANVA_KV.delete('st:' + state);
        const st = JSON.parse(raw);
        const err = url.searchParams.get('error');
        if (err) return Response.redirect(`${st.ret}#canva-erro`, 302);
        const d = await tokenRequest(env, {
          grant_type: 'authorization_code', code: url.searchParams.get('code'),
          code_verifier: st.verifier, redirect_uri: env.REDIRECT_URI
        });
        await saveTokens(env, st.sid, d);
        return Response.redirect(`${st.ret}#canva-ok`, 302);
      }

      // 3. Estado da ligação
      if (url.pathname === '/canva/status') {
        const sid = req.headers.get('X-Sid');
        if (!validSid(sid)) return json(env, { ligado: false });
        return json(env, { ligado: !!(await env.CANVA_KV.get('tok:' + sid)) });
      }

      // 4. Importar ficheiro (PPTX ou PDF) como design editável
      if (url.pathname === '/canva/import' && req.method === 'POST') {
        const sid = req.headers.get('X-Sid');
        if (!validSid(sid)) return json(env, { error: 'Sessão inválida' }, 401);
        const access = await getAccess(env, sid);
        if (!access) return json(env, { error: 'Liga primeiro o Studio ao Canva.' }, 401);
        const title = (req.headers.get('X-Title') || 'TurboTráfego Studio').slice(0, 50);
        const mime = req.headers.get('Content-Type') || 'application/pdf';
        const body = await req.arrayBuffer();
        const r = await fetch(`${API}/imports`, {
          method: 'POST',
          headers: {
            'Authorization': 'Bearer ' + access, 'Content-Type': 'application/octet-stream',
            'Import-Metadata': JSON.stringify({ title_base64: b64std(enc.encode(title)), mime_type: mime })
          },
          body
        });
        let d = await r.json().catch(() => ({}));
        if (!r.ok) return json(env, { error: d.message || ('Canva ' + r.status) }, r.status);
        let job = d.job;
        for (let i = 0; i < 25 && job.status === 'in_progress'; i++) {
          await new Promise(res => setTimeout(res, 1500));
          const g = await fetch(`${API}/imports/${job.id}`, { headers: { 'Authorization': 'Bearer ' + access } });
          d = await g.json().catch(() => ({}));
          if (!g.ok) return json(env, { error: d.message || ('Canva ' + g.status) }, g.status);
          job = d.job;
        }
        if (job.status === 'success') {
          const des = job.result.designs[0];
          return json(env, { ok: true, edit_url: des.urls.edit_url, view_url: des.urls.view_url, thumb: des.thumbnail?.url });
        }
        if (job.status === 'failed') return json(env, { error: job.error?.message || 'Importação falhou' }, 422);
        return json(env, { pending: true, job: job.id }, 202);
      }

      // 5. Desligar
      if (url.pathname === '/canva/logout' && req.method === 'POST') {
        const sid = req.headers.get('X-Sid');
        if (validSid(sid)) await env.CANVA_KV.delete('tok:' + sid);
        return json(env, { ok: true });
      }

      return new Response('TurboTráfego Canva Worker', { headers: corsHeaders(env) });
    } catch (e) {
      return json(env, { error: e.message }, 500);
    }
  }
};
