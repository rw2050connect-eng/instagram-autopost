// Daily Instagram auto-poster for 2050 Connect apps.
// Usage: node scripts/daily.js [--date YYYY-MM-DD] [--dry] [--only app1,app2] [--no-git]
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');
const { renderAll } = require('./render');
const { makeReel } = require('./reel');
const BRANDS = require('./brands');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const arg = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const DRY = args.includes('--dry');
const NO_GIT = args.includes('--no-git');
const ONLY = arg('--only') ? arg('--only').split(',') : null;
const kigaliNow = () => new Date(Date.now() + 2 * 3600e3);
// Two posts a day: 'morning' = picture at 8:00, 'evening' = Reel at 17:00 (Kigali)
const SLOT = arg('--slot') || process.env.SLOT || (kigaliNow().getUTCHours() >= 12 ? 'evening' : 'morning');

const START = '2026-11-01'; // day 0 of the content calendar
const APPS = ['connect', 'easybuy', 'easybuy2', 'vamos', 'worksmart', 'findme', 'findit', 'abunora'];
const REPO = process.env.GITHUB_REPOSITORY || 'rw2050connect-eng/instagram-autopost';
const BRANCH = process.env.GITHUB_REF_NAME || 'main';
const GRAPH = 'https://graph.facebook.com/v26.0';

const kigaliToday = () => new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 10);
const DATE = arg('--date') || kigaliToday();
const DAY = Math.round((Date.parse(DATE) - Date.parse(START)) / 864e5);
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8')); } catch { return d; } };
const writeJSON = (f, v) => { fs.mkdirSync(path.dirname(path.join(ROOT, f)), { recursive: true }); fs.writeFileSync(path.join(ROOT, f), JSON.stringify(v, null, 2) + '\n'); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const pick = (arr, n) => { n = Math.floor(n); return arr[((n % arr.length) + arr.length) % arr.length]; };

// ---------- Instagram accounts ----------
// Which Instagram username belongs to which app (add new ones here).
const IG_USERNAMES = {
  easybuy: 'easybuy_rwanda',
  easybuy2: 'easybuy_africa_', // same service each day as easybuy, different post
  vamos: 'vamos_travel_ltd',
  worksmart: 'use_work_smart',
  findme: 'find_me_nearby',
  findit: 'find250_',
  connect: '2050connect',
  abunora: '', // posting stopped at the user's request on 18 Dec 2026 (was '_abu_nora_')
};
// The GitHub secret IG_ACCOUNTS holds a long-lived Facebook user token (from Graph API Explorer).
// From it we get each Page's token (Page tokens made from a long-lived user token never expire)
// and keep them encrypted in state/tokens.enc, locked with the secret itself.
const RAW = (process.env.IG_ACCOUNTS || '').trim().replace(/^user\s*[=:]\s*/i, '');
function keyBuf() { return crypto.createHash('sha256').update('ig-autopost:' + RAW).digest(); }
function loadSaved() {
  const f = path.join(ROOT, 'state/tokens.enc');
  if (!RAW || !fs.existsSync(f)) return {};
  try {
    const [iv, tag, data] = fs.readFileSync(f, 'utf8').trim().split('.').map(s => Buffer.from(s, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', keyBuf(), iv); d.setAuthTag(tag);
    return JSON.parse(Buffer.concat([d.update(data), d.final()]).toString('utf8'));
  } catch { console.log('ℹ️  secret changed — fetching Page tokens again'); return {}; }
}
function saveAccounts(acc) {
  if (!RAW) return;
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', keyBuf(), iv);
  const data = Buffer.concat([c.update(JSON.stringify(acc), 'utf8'), c.final()]);
  fs.mkdirSync(path.join(ROOT, 'state'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'state/tokens.enc'), [iv, c.getAuthTag(), data].map(b => b.toString('base64')).join('.') + '\n');
}
async function loadAccounts() {
  const acc = loadSaved();
  const wanted = Object.entries(IG_USERNAMES).filter(([, u]) => u);
  if (RAW) { // refresh every run: new permissions on the key reach the Page tokens straight away
    let url = `${GRAPH}/me/accounts?fields=name,access_token,instagram_business_account{id,username}&limit=100&access_token=${encodeURIComponent(RAW)}`;
    const pages = [];
    while (url) { const j = await (await fetch(url)).json(); if (j.error) { console.warn('⚠️ Facebook login problem:', j.error.message); break; } pages.push(...(j.data || [])); url = j.paging && j.paging.next; }
    for (const [app, user] of wanted) {
      const p = pages.find(p => p.instagram_business_account && p.instagram_business_account.username.toLowerCase() === user.toLowerCase());
      if (p) { acc[app] = { user_id: p.instagram_business_account.id, username: user, token: p.access_token, page: p.name, page_id: p.id }; console.log(`🔗 ${app} → @${user} (Page: ${p.name})`); }
      else if (!acc[app]) console.warn(`⚠️ ${app}: @${user} is not linked to any of your Facebook Pages yet`);
    }
  }
  for (const app of Object.keys(acc)) if (!IG_USERNAMES[app]) delete acc[app];
  return acc;
}
// ---------- EasyBuy live product ----------
async function easybuyProduct(cfg, history, variant = '') {
  const SB = 'https://iwulhmrfgrxdsfucrhud.supabase.co/rest/v1';
  const KEY = process.env.EASYBUY_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Iml3dWxobXJmZ3J4ZHNmdWNyaHVkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTE1ODE1MDEsImV4cCI6MjEwNzE1NzUwMX0.9Qp78pACAYqd1mVY7ZBW2kajbPO-Mw1UUt4B_zem8Qs'; // public website key
  const headers = { apikey: KEY, Authorization: `Bearer ${KEY}` };
  const sizeOf = require('image-size');
  const bad = (t) => cfg.excludeWords.some(w => (t || '').toLowerCase().includes(w));
  const kws = cfg.productKeywords;
  for (let attempt = 0; attempt < kws.length; attempt++) {
    const kw = pick(kws, DAY / 2 + attempt * 7);
    const url = `${SB}/products?select=id,title,price_rwf,category,product_type,origin,ship_eta_min_days,ship_eta_max_days,product_images(url,position)` +
      `&status=eq.active&in_stock=eq.true&market=eq.RW&price_rwf=gte.2000&or=(title.ilike.*${kw}*,category.ilike.*${kw}*)&limit=300`;
    const r = await fetch(url, { headers });
    if (!r.ok) { console.warn('EasyBuy query failed', r.status, await r.text()); continue; }
    const list = (await r.json()).filter(p => p.product_images && p.product_images.length && !bad(p.title) && !bad(p.category) && !bad(p.product_type) && !history.includes(p.id));
    if (!list.length) continue;
    const seed = crypto.createHash('md5').update(DATE + kw + variant).digest().readUInt32BE(0);
    for (let k = 0; k < Math.min(list.length, 8); k++) {
      const p = list[(seed + k) % list.length];
      const img = p.product_images.sort((a, b) => (a.position || 0) - (b.position || 0))[0].url;
      try { // only use sharp photos
        const buf = Buffer.from(await (await fetch(img)).arrayBuffer());
        const dim = sizeOf(buf); if (Math.min(dim.width, dim.height) < 450) continue;
      } catch { continue; }
      const title = p.title.replace(/,\s*(\d+[\w/]*|[SMLX]{1,4})(,\s*[\w/]+)*$/, '').trim(); // drop size lists
      const delivery = p.origin === 'china'
        ? `🌏 Ships from China in about ${p.ship_eta_min_days || 17}–${p.ship_eta_max_days || 24} days.`
        : '🛵 Delivered in Kigali — same day or tomorrow.';
      return { product: p, img, title, delivery, chips: p.origin === 'china' ? ['Ship from China', 'Pay with Mobile Money'] : ['Delivered in Kigali', 'MoMo · Airtel · Cash'] };
    }
  }
  return null;
}

async function easybuyProducts(cfg, exclude, variant, count = 3) {
  const out = []; const seen = new Set(exclude);
  const kws = cfg.productKeywords;
  for (let i = 0; i < kws.length * 2 && out.length < count; i++) {
    const c = { ...cfg, productKeywords: [pick(kws, DAY * 3 + (variant ? [...variant].reduce((a, ch) => a + ch.charCodeAt(0), 0) : 0) + i * 5)] };
    const live = await easybuyProduct(c, [...seen], variant + i);
    if (live && !seen.has(live.product.id) && live.product.origin !== 'china') { seen.add(live.product.id); out.push(live); }
  }
  return out;
}

// ---------- build today's posts ----------
async function buildPosts(state) {
  const posts = [];
  let mainProductId = null; let mainReelIds = [];
  for (const app of APPS) {
    if (ONLY && !ONLY.includes(app)) continue;
    if (!DRY && !IG_USERNAMES[app]) continue; // not connected to Instagram yet
    const b = BRANDS[app];
    let post;
    const isEB = app === 'easybuy' || app === 'easybuy2';
    if (isEB) {
      // EasyBuy only ever posts live products with prices (user's choice, 1 Dec 2026)
      const alt = app === 'easybuy2';
      const cfg = readJSON('content/easybuy.json');
      const variant = (SLOT === 'evening' ? 'r' : 'm') + (alt ? '2' : '1');
      let prods = await easybuyProducts(cfg, [...(state.easybuyHistory || []).slice(-60), ...(alt ? mainReelIds : [])], variant);
      if (prods.length < 2) prods = await easybuyProducts(cfg, alt ? mainReelIds : [], variant + 'x'); // allow repeats from earlier days
      if (prods.length < 2) { console.warn(`⚠️ ${app}: not enough store products found — skipped`); continue; }
      if (!alt) mainReelIds = prods.map(p => p.product.id);
      const lines = prods.map(p => `• ${p.title} — ${Number(p.product.price_rwf).toLocaleString('en-US')} RWF`).join('\n');
      post = { app, reelProducts: prods.map(p => ({ image: p.img, price: p.product.price_rwf, name: p.title })),
        caption: `${alt ? '🔥 Hot right now on EasyBuy Africa' : "🛍️ Today's picks on EasyBuy Africa"}:\n\n${lines}\n\n🛵 Delivered in Kigali, often in 90 minutes.\n💳 Pay with MoMo, Airtel Money or cash.\n\nOrder on easybuyrw.com or in the EasyBuy Africa app — link in bio.`,
        tags: ['#DealOfTheDay', '#Reels'], productIds: prods.map(p => p.product.id) };
    } else {
      post = { app, ...pick(readJSON(`content/${app}.json`), SLOT === 'evening' ? DAY + 15 : DAY) };
    }
    post.reel = true;
    // 5 PM: Reel (+ Story). 8 AM: Story only (user's choice, 1 Dec 2026)
    if (SLOT === 'morning') post.storyOnly = true;
    // Instagram allows at most 5 hashtags
    const tags = [...new Set([...(post.tags || []), ...b.baseTags])].slice(0, 5).join(' ');
    post.fullCaption = `${post.caption}\n\n${tags}`;
    posts.push(post);
  }
  return posts;
}

async function igPublish(acc, imageUrl, caption) {
  const q = (o) => new URLSearchParams({ ...o, access_token: acc.token });
  let r = await fetch(`${GRAPH}/${acc.user_id}/media`, { method: 'POST', body: q({ image_url: imageUrl, caption }) });
  let j = await r.json();
  if (!j.id) throw new Error('create media: ' + JSON.stringify(j));
  const creation = j.id;
  for (let i = 0; i < 20; i++) {
    await sleep(3000);
    j = await (await fetch(`${GRAPH}/${creation}?fields=status_code,status&access_token=${encodeURIComponent(acc.token)}`)).json();
    if (j.status_code === 'FINISHED') break;
    if (j.status_code === 'ERROR') throw new Error('media processing: ' + JSON.stringify(j));
  }
  r = await fetch(`${GRAPH}/${acc.user_id}/media_publish`, { method: 'POST', body: q({ creation_id: creation }) });
  j = await r.json();
  if (!j.id) throw new Error('publish: ' + JSON.stringify(j));
  const p = await (await fetch(`${GRAPH}/${j.id}?fields=permalink&access_token=${encodeURIComponent(acc.token)}`)).json();
  return { id: j.id, permalink: p.permalink };
}

// Facebook Page: the same video as a Page Reel (5 PM) or Page Story (8 AM)
async function fbPublish(acc, file, caption, kind = 'reel') {
  if (!acc.page_id) throw new Error('Page id unknown');
  const edge = kind === 'story' ? 'video_stories' : 'video_reels';
  const q = (o) => new URLSearchParams({ ...o, access_token: acc.token });
  let r = await (await fetch(`${GRAPH}/${acc.page_id}/${edge}`, { method: 'POST', body: q({ upload_phase: 'start' }) })).json();
  if (!r.video_id) throw new Error('start ' + JSON.stringify(r.error || r).slice(0, 200));
  const buf = fs.readFileSync(file);
  const up = await (await fetch(r.upload_url || `https://rupload.facebook.com/video-upload/v26.0/${r.video_id}`, {
    method: 'POST', headers: { Authorization: `OAuth ${acc.token}`, offset: '0', file_size: String(buf.length) }, body: buf })).json();
  if (!up.success) throw new Error('upload ' + JSON.stringify(up).slice(0, 200));
  const fin = kind === 'story' ? { upload_phase: 'finish', video_id: r.video_id }
    : { upload_phase: 'finish', video_id: r.video_id, video_state: 'PUBLISHED', description: caption };
  for (let k = 0; k < 6; k++) { // Facebook may still be processing the upload
    const f = await (await fetch(`${GRAPH}/${acc.page_id}/${edge}`, { method: 'POST', body: q(fin) })).json();
    if (f.success || f.post_id) return f.post_id || r.video_id;
    if (k === 5) throw new Error('finish ' + JSON.stringify(f.error || f).slice(0, 200));
    await sleep(10000);
  }
}

// type REELS (feed + Reels tab) or STORIES (24-hour Story; no caption)
async function igPublishReel(acc, file, caption, type = 'REELS', coverUrl = null) {
  const size = fs.statSync(file).size;
  const q = (o) => new URLSearchParams({ ...o, access_token: acc.token });
  const params = type === 'STORIES' ? { media_type: 'STORIES', upload_type: 'resumable' } : { media_type: 'REELS', upload_type: 'resumable', caption, share_to_feed: 'true' };
  if (coverUrl && type === 'REELS') params.cover_url = coverUrl; // grid preview picture
  let r = await fetch(`${GRAPH}/${acc.user_id}/media`, { method: 'POST', body: q(params) });
  let j = await r.json();
  if (!j.id || !j.uri) throw new Error('create reel: ' + JSON.stringify(j));
  const creation = j.id;
  r = await fetch(j.uri, { method: 'POST', headers: { Authorization: `OAuth ${acc.token}`, offset: '0', file_size: String(size) }, body: fs.readFileSync(file) });
  const up = await r.text();
  if (!r.ok) throw new Error('upload reel: ' + up);
  for (let i = 0; i < 60; i++) {
    await sleep(5000);
    j = await (await fetch(`${GRAPH}/${creation}?fields=status_code,status&access_token=${encodeURIComponent(acc.token)}`)).json();
    if (j.status_code === 'FINISHED') break;
    if (j.status_code === 'ERROR') throw new Error('reel processing: ' + JSON.stringify(j));
  }
  r = await fetch(`${GRAPH}/${acc.user_id}/media_publish`, { method: 'POST', body: q({ creation_id: creation }) });
  j = await r.json();
  if (!j.id) throw new Error('publish reel: ' + JSON.stringify(j));
  const p = await (await fetch(`${GRAPH}/${j.id}?fields=permalink&access_token=${encodeURIComponent(acc.token)}`)).json();
  return { id: j.id, permalink: p.permalink };
}

function git(cmd) { return execSync(cmd, { cwd: ROOT, stdio: 'pipe' }).toString().trim(); }

// Latest post log on GitHub (another run may have posted meanwhile)
function remoteState() {
  if (NO_GIT) return readJSON('state/state.json', { easybuyHistory: [], log: [] });
  git(`git fetch -q origin ${BRANCH}`);
  try { return JSON.parse(git(`git show origin/${BRANCH}:state/state.json`)); } catch { return { easybuyHistory: [], log: [] }; }
}
const alreadyPosted = (st, app) => (st.log || []).some(l => l.date === DATE && l.ok && (l.slot || 'morning') === SLOT && l.app === app);

// Save one log entry to GitHub right away, so no other run can post the same thing again
async function record(entry, accounts, history = []) {
  for (let k = 1; ; k++) {
    try {
      if (!NO_GIT) { git(`git fetch -q origin ${BRANCH}`); git(`git reset -q --hard origin/${BRANCH}`); }
      const st = readJSON('state/state.json', { easybuyHistory: [], log: [] });
      st.log = [...(st.log || []), entry].slice(-400);
      if (history.length) st.easybuyHistory = [...(st.easybuyHistory || []), ...history].slice(-120);
      writeJSON('state/state.json', st);
      saveAccounts(accounts);
      if (NO_GIT) return;
      git(`git add state && git commit -q -m "Log ${entry.app} ${DATE} ${SLOT}" || true`);
      git(`git push -q origin HEAD:${BRANCH}`);
      return;
    } catch (e) { if (k >= 5) { console.error('could not save the log:', e.message); return; } await sleep(4000 * k); }
  }
}

(async () => {
  console.log(`📅 ${DATE} (day ${DAY}) — ${SLOT}${DRY ? ' — DRY RUN' : ''}`);
  // GitHub often starts scheduled runs late, so the workflow starts early and we wait here for the posting time.
  if (!DRY && !arg('--date') && process.env.GITHUB_EVENT_NAME === 'schedule') {
    const kigaliMin = () => { const d = kigaliNow(); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
    const wait = (SLOT === 'evening' ? 17 * 60 : 8 * 60) - kigaliMin();
    if (wait > 0) { console.log(`⏳ waiting ${wait} min until the ${SLOT} post`); await sleep(wait * 60e3); }
  }
  const state = DRY ? readJSON('state/state.json', { easybuyHistory: [], log: [] }) : remoteState(); // fresh from GitHub
  const done = new Set((state.log || []).filter(l => l.date === DATE && l.ok && (l.slot || 'morning') === SLOT).map(l => l.app));
  const posts = (await buildPosts(state)).filter(p => !done.has(p.app));
  if (!posts.length) { console.log(`Everything for this ${SLOT} is already posted.`); return; }

  const outDir = path.join(ROOT, 'posts', DATE);
  const tracks = fs.readdirSync(path.join(ROOT, 'music')).filter(f => f.endsWith('.m4a')).sort();
  for (const [i, p] of posts.entries()) {
    try {
      if (p.reel) { const r = await makeReel(p, path.join(outDir, `${p.app}-reel-${SLOT}.mp4`), path.join(ROOT, 'music', pick(tracks, DAY + i))); p.file = r.file; p.cover = r.cover; console.log(`🎬 reel ${p.app}`); }
      else await renderAll([p], outDir);
    } catch (e) { console.error(`❌ render ${p.app}:`, e.message); p.renderFailed = true; }
  }
  for (const p of posts) if (!p.renderFailed) fs.writeFileSync(path.join(outDir, `${p.app}${p.reel ? `-reel-${SLOT}` : ''}.txt`), p.fullCaption);
  console.log(`🎨 rendered ${posts.filter(p => !p.renderFailed).length} ${SLOT} posts → posts/${DATE}/`);
  if (DRY) return;

  // images must be online before Instagram can fetch them
  if (!NO_GIT) git('git config user.name "2050 Connect autopost" && git config user.email "rw2050connect@gmail.com"');
  if (!NO_GIT && SLOT === 'morning') {
    git(`git add posts/${DATE} && git commit -m "Posts for ${DATE}" || true`);
    git(`git push origin HEAD:${BRANCH}`);
    await sleep(8000);
  }

  // Reel covers (grid preview pictures) go on a separate 'covers' branch that is replaced every run
  const withCover = posts.filter(p => !p.storyOnly && p.cover && fs.existsSync(p.cover));
  if (!NO_GIT && withCover.length) {
    try {
      const idx = path.join(require('os').tmpdir(), `covers-index-${process.pid}`);
      const env = { ...process.env, GIT_INDEX_FILE: idx };
      const run = (c) => execSync(c, { cwd: ROOT, env, stdio: 'pipe' }).toString().trim();
      for (const p of withCover) {
        const name = `${DATE}/${p.app}-${SLOT}.jpg`;
        const sha = run(`git hash-object -w "${p.cover}"`);
        run(`git update-index --add --cacheinfo 100644,${sha},${name}`);
        p.coverUrl = `https://raw.githubusercontent.com/${REPO}/covers/${name}`;
      }
      const commit = run(`git commit-tree ${run('git write-tree')} -m "Reel covers ${DATE} ${SLOT}"`);
      run(`git push -q -f origin ${commit}:refs/heads/covers`);
      fs.rmSync(idx, { force: true });
      console.log(`🖼️  ${withCover.length} Reel covers online`);
      await sleep(8000);
    } catch (e) { console.warn('⚠️ covers not uploaded, Reels will use the first frame:', e.message.slice(0, 200)); withCover.forEach(p => delete p.coverUrl); }
  }

  const accounts = await loadAccounts();
  let failures = 0;
  for (const p of posts) {
    if (p.renderFailed) { failures++; continue; }
    const acc = accounts[p.app];
    if (!acc) {
      console.log(`⏭️  ${p.app}: @${IG_USERNAMES[p.app] || '?'} is not linked to a Facebook Page yet — skipped`);
      continue;
    }
    if (alreadyPosted(remoteState(), p.app)) { console.log(`⏭️  ${p.app}: already posted this ${SLOT} — skipped`); continue; }
    const url = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/posts/${DATE}/${p.app}.jpg`;
    let entry;
    try {
      let res;
      if (p.storyOnly) { // 8 AM: Story only
        await igPublishReel(acc, p.file, '', 'STORIES');
        console.log(`📲 ${p.app} (${SLOT}): posted to Story`);
        entry = { date: DATE, slot: SLOT, app: p.app, ok: true, story: true, storyOnly: true };
      } else if (p.reel) {
        try { res = await igPublishReel(acc, p.file, p.fullCaption, 'REELS', p.coverUrl); }
        catch (e) { // never lose a Reel because of its cover picture
          if (!p.coverUrl || !/^(create reel|upload reel|reel processing)/.test(e.message)) throw e;
          console.warn(`⚠️ ${p.app}: cover refused (${e.message.slice(0, 120)}) — posting without it`);
          res = await igPublishReel(acc, p.file, p.fullCaption, 'REELS');
        }
      } else res = await igPublish(acc, url, p.fullCaption);
      if (!p.storyOnly) {
      console.log(`✅ ${p.app} (${SLOT}): ${res.permalink}`);
      entry = { date: DATE, slot: SLOT, app: p.app, ok: true, permalink: res.permalink };
      }
      if (p.reel && !p.storyOnly) { // the same video also goes to the account's Story
        try { await igPublishReel(acc, p.file, '', 'STORIES'); entry.story = true; console.log(`📲 ${p.app}: also posted to Story`); }
        catch (e) { entry.story = false; entry.storyError = e.message.slice(0, 200); console.warn(`⚠️ ${p.app}: Story not posted — ${e.message.slice(0, 200)}`); }
      }
    } catch (e) {
      failures++;
      console.error(`❌ ${p.app}: ${e.message}`);
      entry = { date: DATE, slot: SLOT, app: p.app, ok: false, error: e.message.slice(0, 300) };
    }
    if (entry.ok && p.reel && p.file) { // also share to the linked Facebook Page
      try { await fbPublish(acc, p.file, p.fullCaption, p.storyOnly ? 'story' : 'reel'); entry.fb = true; console.log(`📘 ${p.app}: also on Facebook (${acc.page}) as a ${p.storyOnly ? 'Story' : 'Reel'}`); }
      catch (e) { entry.fb = false; entry.fbError = e.message.slice(0, 200); console.warn(`⚠️ ${p.app}: Facebook post failed — ${e.message.slice(0, 200)}`); }
    }
    await record(entry, accounts, entry.ok ? [p.productId, ...(p.productIds || [])].filter(Boolean) : []);
  }
  if (failures) { console.error(`${failures} post(s) failed`); process.exit(1); }
})().catch(e => { console.error(e); process.exit(1); });
