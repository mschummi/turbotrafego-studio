// TurboTráfego Studio, ligação ao Canva (Canva Connect API)
// Cloudflare Worker. Precisa de:
//   Variáveis: CANVA_CLIENT_ID, REDIRECT_URI, ALLOWED_ORIGIN (ex: https://mschummi.github.io)
//   Segredo:   CANVA_CLIENT_SECRET   (colocado por ti em Settings > Variables and Secrets)
//   KV:        CANVA_KV              (namespace ligado ao Worker)
//   Meta:      META_APP_ID (variável), META_APP_SECRET (segredo)
//   Instagram direto (sem Página): IG_APP_ID (variável), IG_APP_SECRET (segredo)
//   Imagens:   binding Workers AI com o nome AI (gera os fundos dos criativos)
//   Cron:      * * * * *  (publica os agendamentos)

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


// ════════════════════════════════════════════════════════════
// META: Instagram e páginas de Facebook
// ════════════════════════════════════════════════════════════
const GRAPH = 'https://graph.facebook.com/v23.0';
const META_SCOPES = 'pages_show_list,pages_read_engagement,pages_manage_posts,instagram_basic,instagram_content_publish,business_management';

async function graph(path, params = {}, method = 'GET') {
  const u = new URL(GRAPH + path);
  let opts = { method };
  if (method === 'GET') Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, typeof v === 'string' ? v : JSON.stringify(v)));
  else opts = { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params) };
  const r = await fetch(u, opts);
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw new Error('Meta: ' + (d.error?.error_user_msg || d.error?.message || r.status));
  return d;
}
async function metaPages(userToken) {
  const d = await graph('/me/accounts', { fields: 'id,name,access_token,instagram_business_account{id,username}', limit: '100', access_token: userToken });
  return (d.data || []).map(p => ({ id: p.id, name: p.name, token: p.access_token, ig: p.instagram_business_account ? { id: p.instagram_business_account.id, username: p.instagram_business_account.username } : null }));
}


// ── Instagram direto (login do próprio Instagram, não precisa de Página) ──
const IGAPI = 'https://graph.instagram.com/v23.0';
const IGL_SCOPES = 'instagram_business_basic,instagram_business_content_publish';
async function graphIG(path, params = {}, method = 'GET') {
  const u = new URL(IGAPI + path);
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, typeof v === 'string' ? v : (typeof v === 'object' ? JSON.stringify(v) : String(v))));
  const r = await fetch(u, { method });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw new Error('Instagram: ' + (d.error?.error_user_msg || d.error?.message || r.status));
  return d;
}
async function iglGet(env, sid) { return JSON.parse(await env.CANVA_KV.get('igl:' + sid) || 'null'); }
async function iglAccount(env, sid, id) {
  const st = await iglGet(env, sid);
  const a = st?.accounts?.find(x => x.id === id);
  if (!a) throw new Error('Conta de Instagram não está ligada. Liga outra vez em Definições.');
  // o token dura 60 dias: renova uma vez por semana
  if (Date.now() - a.em > 7 * 86400000) {
    try {
      const d = await graphIG('/refresh_access_token', { grant_type: 'ig_refresh_token', access_token: a.token });
      a.token = d.access_token; a.em = Date.now();
      await env.CANVA_KV.put('igl:' + sid, JSON.stringify(st), { expirationTtl: 60 * 60 * 24 * 90 });
    } catch (e) { /* mantém o token atual */ }
  }
  return a;
}

// exporta o design do Canva (JPG por página ou MP4) e devolve os URLs
async function canvaExport(env, sid, designId, tipo) {
  const access = await getAccess(env, sid);
  if (!access) throw new Error('Studio não está ligado ao Canva.');
  const format = tipo === 'reel' ? { type: 'mp4', quality: 'vertical_1080p' } : { type: 'jpg', quality: 95 };
  const r = await fetch(`${API}/exports`, { method: 'POST', headers: { 'Authorization': 'Bearer ' + access, 'Content-Type': 'application/json' }, body: JSON.stringify({ design_id: designId, format }) });
  let d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Canva export: ' + (d.message || r.status));
  let job = d.job;
  for (let i = 0; i < 30 && job.status === 'in_progress'; i++) {
    await new Promise(res => setTimeout(res, 2000));
    const g = await fetch(`${API}/exports/${job.id}`, { headers: { 'Authorization': 'Bearer ' + access } });
    d = await g.json().catch(() => ({})); job = d.job;
  }
  if (job.status !== 'success') throw new Error('Canva export: ' + (job.error?.message || job.status));
  return job.urls;
}

async function igContainerStatus(id, token, g = graph) {
  const d = await g('/' + id, { fields: 'status_code', access_token: token });
  return d.status_code;
}

// avança um trabalho de publicação um passo de cada vez (corre no cron)
async function avancarJob(env, key, job, base) {
  const save = () => env.CANVA_KV.put(key, JSON.stringify(job), { expirationTtl: 60 * 60 * 24 * 60 });
  const direct = String(job.pageId).startsWith('ig:');
  let page, tok, G = graph;
  if (direct) {
    const a = await iglAccount(env, job.sid, job.pageId.slice(3));
    page = { id: a.id, name: '@' + a.username, ig: { id: a.id, username: a.username } };
    tok = a.token; G = graphIG; job.fb = false;
  } else {
    const meta = JSON.parse(await env.CANVA_KV.get('meta:' + job.sid) || 'null');
    if (!meta) throw new Error('Studio não está ligado ao Meta.');
    page = (meta.pages || []).find(p => p.id === job.pageId);
    if (!page) throw new Error('Página de Facebook não encontrada na ligação ao Meta.');
    tok = page.token;
  }
  const mediaUrls = () => job.urls.map((_, n) => `${base}/media/${job.id}/${n}`);

  if (job.etapa === 'exportar') {
    job.urls = await canvaExport(env, job.sid, job.designId, job.tipo);
    if (job.tipo === 'post') job.urls = job.urls.slice(0, 1);
    if (job.tipo === 'carrossel') job.urls = job.urls.slice(0, 10);
    job.etapa = job.ig ? 'ig_criar' : 'fb'; job.estado = 'a publicar'; await save();
  }
  if (job.etapa === 'ig_criar') {
    const igId = page.ig?.id; if (!igId) throw new Error('Esta página não tem Instagram profissional ligado.');
    const urls = mediaUrls();
    if (job.tipo === 'reel') {
      const c = await G(`/${igId}/media`, { media_type: 'REELS', video_url: urls[0], caption: job.legenda, share_to_feed: true, access_token: tok }, 'POST');
      job.igContainer = c.id;
    } else if (job.tipo === 'carrossel' && urls.length > 1) {
      const kids = [];
      for (const u of urls) kids.push((await G(`/${igId}/media`, { image_url: u, is_carousel_item: true, access_token: tok }, 'POST')).id);
      const c = await G(`/${igId}/media`, { media_type: 'CAROUSEL', children: kids.join(','), caption: job.legenda, access_token: tok }, 'POST');
      job.igContainer = c.id;
    } else {
      const c = await G(`/${igId}/media`, { image_url: urls[0], caption: job.legenda, access_token: tok }, 'POST');
      job.igContainer = c.id;
    }
    job.etapa = 'ig_publicar'; await save();
  }
  if (job.etapa === 'ig_publicar') {
    const st = await igContainerStatus(job.igContainer, tok, G);
    if (st === 'ERROR' || st === 'EXPIRED') throw new Error('Instagram recusou o ficheiro (' + st + ').');
    if (st !== 'FINISHED') return; // vídeo ainda a processar, volta no próximo minuto
    const p = await G(`/${page.ig.id}/media_publish`, { creation_id: job.igContainer, access_token: tok }, 'POST');
    job.igPost = p.id; job.etapa = job.fb ? 'fb' : 'fim'; await save();
  }
  if (job.etapa === 'fb') {
    const urls = mediaUrls();
    if (job.tipo === 'reel') {
      const v = await graph(`/${page.id}/videos`, { file_url: urls[0], description: job.legenda, access_token: tok }, 'POST');
      job.fbPost = v.id;
    } else if (urls.length > 1) {
      const ids = [];
      for (const u of urls) ids.push((await graph(`/${page.id}/photos`, { url: u, published: false, access_token: tok }, 'POST')).id);
      const f = await graph(`/${page.id}/feed`, { message: job.legenda, attached_media: ids.map(id => ({ media_fbid: id })), access_token: tok }, 'POST');
      job.fbPost = f.id;
    } else {
      const f = await graph(`/${page.id}/photos`, { url: urls[0], caption: job.legenda, access_token: tok }, 'POST');
      job.fbPost = f.post_id || f.id;
    }
    job.etapa = 'fim'; await save();
  }
  if (job.etapa === 'fim') { job.estado = 'publicado'; job.publicadoEm = new Date().toISOString(); await save(); }
}

async function correrFila(env, base) {
  const now = Date.now();
  const list = await env.CANVA_KV.list({ prefix: 'job:' });
  for (const k of list.keys) {
    const job = JSON.parse(await env.CANVA_KV.get(k.name) || 'null');
    if (!job || ['publicado', 'erro', 'cancelado'].includes(job.estado)) continue;
    if (new Date(job.quando).getTime() > now) continue;
    try { await avancarJob(env, k.name, job, base); }
    catch (e) { job.estado = 'erro'; job.erro = e.message; await env.CANVA_KV.put(k.name, JSON.stringify(job), { expirationTtl: 60 * 60 * 24 * 60 }); }
  }
}

async function metaRoutes(req, env, url, ctx) {
  const base = url.origin;
  if (url.pathname === '/meta/login') {
    const sid = url.searchParams.get('sid'); const ret = url.searchParams.get('return') || env.ALLOWED_ORIGIN;
    if (!validSid(sid)) return new Response('sid inválido', { status: 400 });
    if (!ret.startsWith(env.ALLOWED_ORIGIN + '/') && ret !== env.ALLOWED_ORIGIN) return new Response('return inválido', { status: 400 });
    const state = rand(24);
    await env.CANVA_KV.put('mst:' + state, JSON.stringify({ sid, ret }), { expirationTtl: 600 });
    const q = new URLSearchParams({ client_id: env.META_APP_ID, redirect_uri: base + '/meta/callback', state, scope: META_SCOPES, response_type: 'code' });
    return Response.redirect('https://www.facebook.com/v23.0/dialog/oauth?' + q, 302);
  }
  if (url.pathname === '/meta/callback') {
    const raw = await env.CANVA_KV.get('mst:' + (url.searchParams.get('state') || ''));
    if (!raw) return new Response('Pedido expirado. Volta ao Studio e liga outra vez.', { status: 400 });
    const st = JSON.parse(raw);
    if (url.searchParams.get('error')) return Response.redirect(st.ret + '#meta-erro', 302);
    const short = await graph('/oauth/access_token', { client_id: env.META_APP_ID, client_secret: env.META_APP_SECRET, redirect_uri: base + '/meta/callback', code: url.searchParams.get('code') });
    const long = await graph('/oauth/access_token', { grant_type: 'fb_exchange_token', client_id: env.META_APP_ID, client_secret: env.META_APP_SECRET, fb_exchange_token: short.access_token });
    const pages = await metaPages(long.access_token);
    await env.CANVA_KV.put('meta:' + st.sid, JSON.stringify({ user: long.access_token, pages, em: Date.now() }), { expirationTtl: 60 * 60 * 24 * 60 });
    return Response.redirect(st.ret + '#meta-ok', 302);
  }
  if (url.pathname === '/igl/login') {
    const sid = url.searchParams.get('sid'); const ret = url.searchParams.get('return') || env.ALLOWED_ORIGIN;
    if (!validSid(sid)) return new Response('sid inválido', { status: 400 });
    if (!ret.startsWith(env.ALLOWED_ORIGIN + '/') && ret !== env.ALLOWED_ORIGIN) return new Response('return inválido', { status: 400 });
    if (!env.IG_APP_ID || !env.IG_APP_SECRET) return new Response('Faltam IG_APP_ID e IG_APP_SECRET no Worker.', { status: 500 });
    const state = rand(24);
    await env.CANVA_KV.put('mst:' + state, JSON.stringify({ sid, ret, igl: true }), { expirationTtl: 600 });
    const q = new URLSearchParams({ client_id: env.IG_APP_ID, redirect_uri: base + '/igl/callback', response_type: 'code', scope: IGL_SCOPES, state, force_reauth: 'true' });
    return Response.redirect('https://www.instagram.com/oauth/authorize?' + q, 302);
  }
  if (url.pathname === '/igl/callback') {
    const raw = await env.CANVA_KV.get('mst:' + (url.searchParams.get('state') || ''));
    if (!raw) return new Response('Pedido expirado. Volta ao Studio e liga outra vez.', { status: 400 });
    const st = JSON.parse(raw);
    if (url.searchParams.get('error') || !url.searchParams.get('code')) return Response.redirect(st.ret + '#meta-erro', 302);
    const r = await fetch('https://api.instagram.com/oauth/access_token', { method: 'POST', body: new URLSearchParams({
      client_id: env.IG_APP_ID, client_secret: env.IG_APP_SECRET, grant_type: 'authorization_code', redirect_uri: base + '/igl/callback', code: url.searchParams.get('code') }) });
    let d = await r.json().catch(() => ({}));
    if (d.data && d.data[0]) d = d.data[0];
    if (!r.ok || !d.access_token) throw new Error('Instagram: ' + (d.error_message || d.error?.message || r.status));
    const long = await graphIG('/access_token', { grant_type: 'ig_exchange_token', client_secret: env.IG_APP_SECRET, access_token: d.access_token });
    const me = await graphIG('/me', { fields: 'user_id,username,account_type', access_token: long.access_token });
    const acc = { id: String(me.user_id || d.user_id || me.id), username: me.username, tipo: me.account_type, token: long.access_token, em: Date.now() };
    const cur = (await iglGet(env, st.sid)) || { accounts: [] };
    cur.accounts = cur.accounts.filter(x => x.id !== acc.id).concat(acc);
    await env.CANVA_KV.put('igl:' + st.sid, JSON.stringify(cur), { expirationTtl: 60 * 60 * 24 * 90 });
    return Response.redirect(st.ret + '#meta-ok', 302);
  }
  if (url.pathname === '/ai/image' && req.method === 'POST') {
    const sid = req.headers.get('X-Sid'); if (!validSid(sid)) return json(env, { error: 'Sessão inválida' }, 401);
    if (!env.AI) return json(env, { error: 'Falta ligar o Workers AI ao Worker: Settings, Bindings, Add, Workers AI, nome AI. Depois faz Deploy.' }, 501);
    let pr = ''; try { pr = String((await req.json()).prompt || '').slice(0, 1500); } catch (e) {}
    if (!pr) return json(env, { error: 'Falta o prompt' }, 400);
    try {
      const out = await env.AI.run('@cf/black-forest-labs/flux-1-schnell', { prompt: pr, steps: 6 });
      if (!out || !out.image) return json(env, { error: 'O gerador não devolveu imagem' }, 502);
      return json(env, { image: out.image });
    } catch (e) { return json(env, { error: 'Gerador de imagens: ' + String(e.message || e).slice(0, 200) }, 502); }
  }
  if (url.pathname === '/ig/media') {
    const sid = req.headers.get('X-Sid'); if (!validSid(sid)) return json(env, { error: 'Sessão inválida' }, 401);
    const pid = url.searchParams.get('page') || '';
    let items = [];
    if (pid.startsWith('ig:')) {
      const a = await iglAccount(env, sid, pid.slice(3));
      items = (await graphIG('/' + a.id + '/media', { fields: 'media_type,media_url,thumbnail_url', limit: '20', access_token: a.token })).data || [];
    } else {
      const m = JSON.parse(await env.CANVA_KV.get('meta:' + sid) || 'null');
      const page = (m?.pages || []).find(p => p.id === pid);
      if (!page?.ig) return json(env, { error: 'Esta página não tem Instagram ligado.' }, 400);
      items = (await graph('/' + page.ig.id + '/media', { fields: 'media_type,media_url,thumbnail_url', limit: '20', access_token: page.token })).data || [];
    }
    const urls = items.map(i => i.media_type === 'VIDEO' ? i.thumbnail_url : i.media_url).filter(Boolean).slice(0, 8);
    const images = [];
    for (const u of urls) { const r = await fetch(u); if (!r.ok) continue; const buf = await r.arrayBuffer(); if (buf.byteLength > 1500000) continue; images.push(b64std(buf)); }
    return json(env, { images });
  }
  if (url.pathname === '/meta/accounts') {
    const sid = req.headers.get('X-Sid'); if (!validSid(sid)) return json(env, { ligado: false });
    const m = JSON.parse(await env.CANVA_KV.get('meta:' + sid) || 'null');
    const igl = await iglGet(env, sid);
    if (!m && !igl) return json(env, { ligado: false });
    return json(env, { ligado: true, pages: (m?.pages || []).map(p => ({ id: p.id, name: p.name, ig: p.ig })), igDirect: (igl?.accounts || []).map(a => ({ id: a.id, username: a.username })) });
  }
  if (url.pathname === '/publish' && req.method === 'POST') {
    const sid = req.headers.get('X-Sid'); if (!validSid(sid)) return json(env, { error: 'Sessão inválida' }, 401);
    const b = await req.json();
    if (!b.designId || !b.pageId || !['post', 'carrossel', 'reel'].includes(b.tipo)) return json(env, { error: 'Faltam dados para publicar.' }, 400);
    if (String(b.pageId).startsWith('ig:')) { b.ig = true; b.fb = false; }
    if (!b.ig && !b.fb) return json(env, { error: 'Escolhe Instagram, Facebook ou os dois.' }, 400);
    const id = rand(12);
    const job = { id, sid, designId: b.designId, tipo: b.tipo, legenda: String(b.legenda || '').slice(0, 2200), pageId: b.pageId, ig: !!b.ig, fb: !!b.fb, perfil: b.perfil || '', titulo: String(b.titulo || '').slice(0, 120), quando: b.quando || new Date().toISOString(), criado: new Date().toISOString(), estado: 'agendado', etapa: 'exportar' };
    await env.CANVA_KV.put('job:' + id, JSON.stringify(job), { expirationTtl: 60 * 60 * 24 * 60 });
    if (new Date(job.quando).getTime() <= Date.now()) ctx.waitUntil(correrFila(env, base));
    return json(env, { ok: true, id });
  }
  if (url.pathname === '/jobs') {
    const sid = req.headers.get('X-Sid'); if (!validSid(sid)) return json(env, { jobs: [] });
    const list = await env.CANVA_KV.list({ prefix: 'job:' }); const jobs = [];
    for (const k of list.keys) { const j = JSON.parse(await env.CANVA_KV.get(k.name) || 'null'); if (j && j.sid === sid) { const { sid: _s, urls: _u, ...pub } = j; jobs.push(pub); } }
    jobs.sort((a, b) => String(b.quando).localeCompare(String(a.quando)));
    return json(env, { jobs });
  }
  if (url.pathname === '/jobs/cancel' && req.method === 'POST') {
    const sid = req.headers.get('X-Sid'); const { id } = await req.json();
    const raw = await env.CANVA_KV.get('job:' + id); const j = raw && JSON.parse(raw);
    if (!j || j.sid !== sid) return json(env, { error: 'Não encontrado' }, 404);
    if (j.estado !== 'agendado') return json(env, { error: 'Já não dá para cancelar: ' + j.estado }, 409);
    j.estado = 'cancelado'; await env.CANVA_KV.put('job:' + id, JSON.stringify(j), { expirationTtl: 60 * 60 * 24 * 7 });
    return json(env, { ok: true });
  }
  // o Instagram e o Facebook vão buscar os ficheiros aqui
  const m = url.pathname.match(/^\/media\/([A-Za-z0-9_-]+)\/(\d+)$/);
  if (m) {
    const j = JSON.parse(await env.CANVA_KV.get('job:' + m[1]) || 'null');
    const src = j?.urls?.[+m[2]]; if (!src) return new Response('Não encontrado', { status: 404 });
    const r = await fetch(src);
    return new Response(r.body, { status: r.status, headers: { 'Content-Type': j.tipo === 'reel' ? 'video/mp4' : 'image/jpeg', 'Cache-Control': 'public, max-age=3600' } });
  }
  return null;
}

// ---------- AUTOMÁTICO: pesquisa diária de temas virais ----------
// Precisa do Secret ANTHROPIC_API_KEY (Settings, Variables and Secrets, tipo Secret).
function lisboaAgora() {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
  const g = t => f.find(x => x.type === t).value; const h = g('hour') === '24' ? '00' : g('hour');
  return { data: g('year') + '-' + g('month') + '-' + g('day'), hm: h + ':' + g('minute') };
}
async function pesquisarTemas(env, sid, perfil, cfg) {
  const chave = 'temas:' + sid + ':' + perfil;
  if (!env.ANTHROPIC_API_KEY) { await env.CANVA_KV.put(chave, JSON.stringify({ erro: 'Falta o Secret ANTHROPIC_API_KEY no Worker.', em: new Date().toISOString(), temas: [] }), { expirationTtl: 60 * 60 * 24 * 3 }); return; }
  const hoje = lisboaAgora().data;
  const pedido = 'Hoje é ' + hoje + '. Pesquisa na web o que está a viralizar AGORA (últimas 48 horas) e que um criador de conteúdo português pode aproveitar. Foco do perfil: ' + (cfg.foco || 'marketing digital, IA e negócios') + '. Procura temas, notícias, formatos e ganchos com tração real no Instagram, TikTok, LinkedIn, YouTube e notícias em Portugal e no mundo. Escolhe 8 temas concretos, cada um com um ângulo aplicável ao foco. Escreve em Português de Portugal, sem travessões. Devolve APENAS um array JSON: [{"titulo":"tema em frase curta","porque":"porque está a viralizar, em 1 frase","gancho":"gancho de abertura sugerido","fonte":"nome da fonte ou rede"}]';
  let temas = [], erro = '';
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 3000, tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 6 }], messages: [{ role: 'user', content: pedido }] }) });
    const d = await r.json();
    if (!r.ok) throw new Error((d.error && d.error.message) || ('API ' + r.status));
    const txt = (d.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
    const a = txt.indexOf('['), b = txt.lastIndexOf(']');
    if (a < 0 || b < a) throw new Error('Resposta sem lista de temas');
    temas = JSON.parse(txt.slice(a, b + 1)).slice(0, 10).map(t => ({ id: rand(6), titulo: String(t.titulo || '').replace(/[—–]/g, ',').slice(0, 160), porque: String(t.porque || '').replace(/[—–]/g, ',').slice(0, 240), gancho: String(t.gancho || '').replace(/[—–]/g, ',').slice(0, 200), fonte: String(t.fonte || '').slice(0, 80) })).filter(t => t.titulo);
  } catch (e) { erro = String(e.message || e).slice(0, 200); }
  await env.CANVA_KV.put(chave, JSON.stringify({ data: hoje, em: new Date().toISOString(), temas, erro }), { expirationTtl: 60 * 60 * 24 * 3 });
}
async function pesquisarSons(env, sid, forcar) {
  const chave = 'sons:' + sid;
  if (!forcar) { const c = JSON.parse(await env.CANVA_KV.get(chave) || 'null'); if (c) return c; }
  if (!env.ANTHROPIC_API_KEY) return { erro: 'Falta o Secret ANTHROPIC_API_KEY no Worker.', sons: [] };
  const hoje = lisboaAgora().data;
  const pedido = 'Hoje é ' + hoje + '. Pesquisa na web quais são os áudios e músicas em tendência AGORA nos Reels do Instagram em Portugal (esta semana). Usa só o que encontrares em fontes datadas desta semana ou do último mês. Não inventes nomes. Se não encontrares com fontes, devolve []. Responde APENAS com um array JSON de até 8 itens no formato [{"nome":"...","artista":"...","nota":"uma frase curta sobre o tipo de Reel em que está a ser usado"}]. Sem travessões.';
  let sons = [], erro = '';
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 2000, tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }], messages: [{ role: 'user', content: pedido }] }) });
    const d = await r.json();
    if (!r.ok) throw new Error((d.error && d.error.message) || ('API ' + r.status));
    const txt = (d.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
    const a = txt.indexOf('['), b = txt.lastIndexOf(']');
    if (a >= 0 && b > a) sons = JSON.parse(txt.slice(a, b + 1)).slice(0, 8).map(x => ({ nome: String(x.nome || '').replace(/[—–]/g, ',').slice(0, 120), artista: String(x.artista || '').replace(/[—–]/g, ',').slice(0, 120), nota: String(x.nota || '').replace(/[—–]/g, ',').slice(0, 200) })).filter(x => x.nome);
  } catch (e) { erro = String(e.message || e).slice(0, 200); }
  const out = { data: hoje, sons, erro };
  if (!erro) await env.CANVA_KV.put(chave, JSON.stringify(out), { expirationTtl: 60 * 60 * 12 });
  return out;
}
async function correrAuto(env) {
  const { data, hm } = lisboaAgora();
  const list = await env.CANVA_KV.list({ prefix: 'auto:' });
  for (const k of list.keys) {
    const cfg = JSON.parse(await env.CANVA_KV.get(k.name) || 'null');
    if (!cfg || !cfg.ativo || !cfg.hora || hm < cfg.hora || cfg.ultimaData === data) continue;
    cfg.ultimaData = data; await env.CANVA_KV.put(k.name, JSON.stringify(cfg)); // trava antes de correr
    const [, sid, perfil] = k.name.split(':');
    await pesquisarTemas(env, sid, perfil, cfg);
  }
}

// ---------- Referências do Instagram (melhor esforço) ----------
function metaDe(html, nome) {
  const re = new RegExp('<meta[^>]+(?:property|name)=["\']' + nome + '["\'][^>]*content=["\']([^"\']*)["\']', 'i');
  const re2 = new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]*(?:property|name)=["\']' + nome + '["\']', 'i');
  const m = html.match(re) || html.match(re2);
  return m ? m[1].replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))) : '';
}
async function refRoutes(req, env, url) {
  if (!url.pathname.startsWith('/ref/')) return null;
  const sid = req.headers.get('X-Sid'); if (!validSid(sid)) return json(env, { error: 'Sessão inválida' }, 401);
  if (url.pathname === '/ref/ig') {
    let u; try { u = new URL(url.searchParams.get('url') || ''); } catch (e) { return json(env, { ok: false, erro: 'Ligação inválida' }, 400); }
    const okHost = u.protocol === 'https:' && /(^|\.)instagram\.com$/.test(u.hostname);
    const okPath = /^\/(?:[^/]+\/)?(p|reel|reels|tv)\/[A-Za-z0-9_-]+/.test(u.pathname);
    if (!okHost || !okPath) return json(env, { ok: false, erro: 'Só aceito ligações de posts, carrosséis ou Reels do Instagram.' }, 400);
    u.search = '';
    try {
      const r = await fetch(u.toString(), { headers: { 'User-Agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)', 'Accept-Language': 'pt-PT,pt;q=0.9,en;q=0.5' }, redirect: 'follow' });
      const html = await r.text();
      const desc = metaDe(html, 'og:description'), title = metaDe(html, 'og:title'), img = metaDe(html, 'og:image'), tipo = metaDe(html, 'og:type');
      if (!desc && !title && !img) return json(env, { ok: false, erro: 'O Instagram não deixou ler esta ligação sem iniciar sessão. Larga o vídeo ou os screenshots ao lado do link.' });
      let imagem = '';
      if (img) { try { const ir = await fetch(img); if (ir.ok) { const buf = new Uint8Array(await ir.arrayBuffer()); if (buf.length < 1800000) { let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000)); imagem = btoa(s); } } } catch (e) {} }
      return json(env, { ok: true, titulo: title.slice(0, 400), legenda: desc.slice(0, 2500), tipo: tipo.slice(0, 40), imagem });
    } catch (e) { return json(env, { ok: false, erro: 'Não consegui abrir a ligação: ' + String(e.message || e).slice(0, 120) }); }
  }
  if (url.pathname === '/ref/transcrever' && req.method === 'POST') {
    if (!env.AI) return json(env, { error: 'O Worker não tem o binding AI.' }, 500);
    const b = await req.json(); const audio = String(b.audio || ''); if (!audio || audio.length > 6000000) return json(env, { error: 'Áudio em falta ou demasiado grande' }, 400);
    try {
      const o = await env.AI.run('@cf/openai/whisper-large-v3-turbo', { audio, language: 'pt' });
      return json(env, { ok: true, texto: String((o && o.text) || '').slice(0, 8000) });
    } catch (e) { return json(env, { error: 'Transcrição falhou: ' + String(e.message || e).slice(0, 160) }, 502); }
  }
  return null;
}
async function autoRoutes(req, env, url, ctx) {
  if (!url.pathname.startsWith('/auto/')) return null;
  const sid = req.headers.get('X-Sid'); if (!validSid(sid)) return json(env, { error: 'Sessão inválida' }, 401);
  const perfil = (url.searchParams.get('perfil') || '').replace(/[^a-z]/g, '').slice(0, 12);
  if (url.pathname === '/auto/sons') return json(env, await pesquisarSons(env, sid, url.searchParams.get('refresh') === '1'));
  if (url.pathname === '/auto/estado') {
    if (!perfil) return json(env, { error: 'Falta o perfil' }, 400);
    const cfg = JSON.parse(await env.CANVA_KV.get('auto:' + sid + ':' + perfil) || 'null') || { ativo: false, hora: '08:00', foco: '' };
    const temas = JSON.parse(await env.CANVA_KV.get('temas:' + sid + ':' + perfil) || 'null');
    return json(env, { chave: !!env.ANTHROPIC_API_KEY, cfg, temas, agora: lisboaAgora() });
  }
  if (url.pathname === '/auto/cfg' && req.method === 'POST') {
    const b = await req.json(); const p = String(b.perfil || '').replace(/[^a-z]/g, '').slice(0, 12); if (!p) return json(env, { error: 'Falta o perfil' }, 400);
    const hora = /^\d\d:\d\d$/.test(b.hora || '') ? b.hora : '08:00';
    const ant = JSON.parse(await env.CANVA_KV.get('auto:' + sid + ':' + p) || 'null') || {};
    const cfg = { ativo: !!b.ativo, hora, foco: String(b.foco || '').slice(0, 800), ultimaData: hora !== ant.hora ? '' : (ant.ultimaData || '') };
    await env.CANVA_KV.put('auto:' + sid + ':' + p, JSON.stringify(cfg)); return json(env, { ok: true, cfg });
  }
  if (url.pathname === '/auto/pesquisar' && req.method === 'POST') {
    const b = await req.json(); const p = String(b.perfil || '').replace(/[^a-z]/g, '').slice(0, 12); if (!p) return json(env, { error: 'Falta o perfil' }, 400);
    const cfg = JSON.parse(await env.CANVA_KV.get('auto:' + sid + ':' + p) || 'null') || { foco: String(b.foco || '') };
    if (!env.ANTHROPIC_API_KEY) return json(env, { error: 'Falta o Secret ANTHROPIC_API_KEY no Worker.' }, 501);
    await pesquisarTemas(env, sid, p, cfg);
    return json(env, { ok: true, temas: JSON.parse(await env.CANVA_KV.get('temas:' + sid + ':' + p) || 'null') });
  }
  return null;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(correrFila(env, env.PUBLIC_BASE || 'https://turbotrafego-canva.souwer2007.workers.dev'));
    ctx.waitUntil(correrAuto(env));
  },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders(env) });

    try {
      const refRes = await refRoutes(req, env, url);
      if (refRes) return refRes;
      const autoRes = await autoRoutes(req, env, url, ctx);
      if (autoRes) return autoRes;
      const metaRes = await metaRoutes(req, env, url, ctx);
      if (metaRes) return metaRes;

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
          return json(env, { ok: true, design_id: des.id, edit_url: des.urls.edit_url, view_url: des.urls.view_url, thumb: des.thumbnail?.url });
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
