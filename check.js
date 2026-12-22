// Tokyo flight price checker: BKK/DMK <-> NRT/HND, 2027-05-02 -> 2027-05-09, 3 adults, THB.
// Never guesses prices: any block/CAPTCHA/parse failure is logged as an error row and skipped.
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const CFG = {
  depart: '2027-05-02', ret: '2027-05-09', adults: 3, threshold: 8000,
  origins: ['BKK', 'DMK'], dests: ['NRT', 'HND'],
  dir: path.join(__dirname, 'tokyo'),
  csv: path.join(__dirname, 'tokyo', 'price_log.csv'),
  json: path.join(__dirname, 'tokyo', 'prices.json'),
};
const CHROMIUM = process.env.CHROMIUM_PATH ||
  (fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined);

// ---------- helpers ----------
function varint(n) { const o = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; o.push(b); } while (n); return Buffer.from(o); }
const ld = (f, b) => Buffer.concat([varint(f << 3 | 2), varint(b.length), b]);
const vi = (f, n) => Buffer.concat([varint(f << 3), varint(n)]);
const leg = (d, a, b) => Buffer.concat([ld(2, Buffer.from(d)), ld(13, ld(2, Buffer.from(a))), ld(14, ld(2, Buffer.from(b)))]);
function tfs(from, to) { // round trip, economy, N adults
  const parts = [ld(3, leg(CFG.depart, from, to)), ld(3, leg(CFG.ret, to, from))];
  for (let i = 0; i < CFG.adults; i++) parts.push(vi(8, 1));
  parts.push(vi(9, 1), vi(19, 1));
  return Buffer.concat(parts).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ---------- booking links ----------
function gfLink(from, to, dep, ret) {
  const legs = [leg(dep, from, to)]; if (ret) legs.push(leg(ret, to, from));
  const parts = legs.map(l => ld(3, l)); for (let i = 0; i < CFG.adults; i++) parts.push(vi(8, 1));
  parts.push(vi(9, 1), vi(19, ret ? 1 : 2));
  const t = Buffer.concat(parts).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `https://www.google.com/travel/flights?hl=th&curr=THB&tfs=${t}`;
}
const aviaLink = l => (l && l.startsWith('/search/') ? 'https://www.aviasales.com' + l : '');
const BLOCK = /captcha|verify you are human|are you a robot|unusual traffic|access denied|press\s*&\s*hold|px-captcha|ยืนยันว่าคุณเป็นมนุษย์|ไม่ใช่หุ่นยนต์|ตรวจพบการเข้าชมที่ผิดปกติ|cf-challenge|just a moment/i;
const prices = (t) => [...t.matchAll(/(?:THB|฿)\s?([\d]{1,3}(?:,\d{3})+|\d{4,6})/g)].map(m => +m[1].replace(/,/g, ''));

const rows = [];
const now = new Date().toISOString();
function add(source, route, perPerson, total, status, note) {
  rows.push({ now, source, route, perPerson, total, status, note });
  console.log(`[${source}] ${route}: ${status}${perPerson ? ` ${perPerson} THB/คน (${total} รวม ${CFG.adults} คน)` : ''}${note ? ' - ' + note : ''}`);
}

async function newPage(browser, locale) {
  const ctx = await browser.newContext({ locale, timezoneId: 'Asia/Bangkok', viewport: { width: 1300, height: 2400 },
    extraHTTPHeaders: { 'Accept-Language': 'th-TH,th;q=0.9,en;q=0.5' } });
  return ctx.newPage();
}

// ---------- Google Flights ----------
async function google(browser, from, to) {
  const route = `${from}-${to}`;
  const url = `https://www.google.com/travel/flights?hl=th&gl=TH&curr=THB&tfs=${tfs(from, to)}`;
  let lastErr = 'unknown';
  for (let attempt = 1; attempt <= 4; attempt++) {
    const page = await newPage(browser, 'th-TH');
    try {
      await page.goto(url, { timeout: 45000 });
      await page.waitForTimeout(15000);
      const t = await page.innerText('body');
      if (BLOCK.test(t) || /\/sorry\//.test(page.url())) { add('google_flights', route, '', '', 'BLOCKED', 'CAPTCHA/bot block: ' + page.url().slice(0, 80)); return; }
      if (/สกุลเงิน\s*THB|Currency\s*THB/.test(t) === false) { lastErr = 'ยืนยันสกุลเงิน THB ไม่ได้'; continue; }
      // Skip the header and drop "other dates for ฿x" suggestions, which are not fares for these dates.
      const fares = s => { const i = s.search(/Duration|ระยะเวลา/); return prices((i >= 0 ? s.slice(i) : s).replace(/(?:ในราคา|for)\s*(?:THB|฿)\s?[\d,]+/g, '')); };
      const list = fares(t);
      try { // cheaper fares can be hidden below "View more flights"
        await page.getByRole('button', { name: /ดูเที่ยวบินเพิ่มเติม|View more flights/ }).first().click({ timeout: 5000 });
        await page.waitForTimeout(8000);
        list.push(...fares(await page.innerText('body')));
      } catch (e) { console.log(`[google_flights] ${route}: กด "ดูเที่ยวบินเพิ่มเติม" ไม่ได้`); }
      if (!list.length) { lastErr = 'ไม่พบราคา (หน้า error/ไม่มีผลลัพธ์) ครั้งที่ ' + attempt; continue; }
      const total = Math.min(...list);
      add('google_flights', route, Math.round(total / CFG.adults), total, 'OK',
        'ราคาที่แสดงเป็นราคารวมผู้ใหญ่ 3 คน รวมภาษี; ค่ากระเป๋าโหลดไม่ยืนยัน (Google ระบุว่าอาจมีเพิ่ม)');
      await page.context().close(); return;
    } catch (e) { lastErr = e.message.split('\n')[0]; }
    finally { await page.context().close().catch(() => {}); }
  }
  add('google_flights', route, '', '', 'ERROR', lastErr);
}

// ---------- trip.com / skyscanner ----------
const num = s => +s.replace(/,/g, '');
// Read only prices the site itself labels as per person; other numbers on the page (date strip, price-alert target) are ignored.
const OTA = {
  'trip.com': {
    note: 'ไป-กลับต่อคน ตั๋วถูกสุดบนหน้า; ราคาอาจรวมส่วนลด PromptPay; เช็กกระเป๋าโหลดในหน้าจองอีกครั้ง',
    parse: t => [...t.matchAll(/฿\s?([\d,]+)\s*\n(?:[^\n฿]*\n){0,3}?\s*ไป-กลับ\s*ต่อคน/g)].map(m => ({ perPerson: num(m[1]), total: num(m[1]) * CFG.adults })),
  },
  skyscanner: {
    note: 'ราคาต่อคนรวมภาษีและค่าธรรมเนียม; ค่ากระเป๋าโหลดไม่ยืนยัน',
    prepare: page => page.getByRole('radio', { name: /ถูกที่สุด/ }).first().click({ timeout: 5000 }),
    parse: t => [...t.matchAll(/฿\s?([\d,]+) ต่อคน\s*ยอดรวม\s*฿\s?([\d,]+)/g)].map(m => ({ perPerson: num(m[1]), total: num(m[2]) })),
  },
};
async function ota(browser, source, route, url) {
  const page = await newPage(browser, 'th-TH');
  try {
    const res = await page.goto(url, { timeout: 45000, waitUntil: 'domcontentloaded' });
    const code = res ? res.status() : 0;
    if ([403, 429, 432].includes(code)) return add(source, route, '', '', 'BLOCKED', `โดนบอทบล็อก (HTTP ${code})`);
    await page.waitForTimeout(20000);
    if (/captcha/i.test(page.url())) return add(source, route, '', '', 'BLOCKED', 'โดนบอทบล็อก (เว็บส่งไปหน้า CAPTCHA)');
    if (OTA[source].prepare) {
      await OTA[source].prepare(page).then(() => page.waitForTimeout(5000)).catch(() => {});
    }
    const t = await page.innerText('body');
    const list = OTA[source].parse(t);
    if (!list.length) {
      if (BLOCK.test(t)) return add(source, route, '', '', 'BLOCKED', 'โดนบอทบล็อก (หน้าแสดง CAPTCHA/ตรวจสอบบอท)');
      return add(source, route, '', '', 'ERROR', `ไม่พบราคาต่อคนเป็น THB ในหน้า (HTTP ${code})`);
    }
    const best = list.reduce((a, c) => (c.perPerson < a.perPerson ? c : a));
    add(source, route, best.perPerson, best.total, 'OK', OTA[source].note);
  } catch (e) { add(source, route, '', '', 'ERROR', e.message.split('\n')[0]); }
  finally { await page.context().close().catch(() => {}); }
}
const tripUrl = () => `https://th.trip.com/flights/showfarefirst?dcity=bkk&acity=tyo&ddate=${CFG.depart}&rdate=${CFG.ret}&triptype=rt&class=y&quantity=${CFG.adults}&locale=th-TH&curr=THB`;
const skyUrl = f => `https://www.skyscanner.co.th/transport/flights/${f.toLowerCase()}/tyoa/${CFG.depart.slice(2).replace(/-/g, '')}/${CFG.ret.slice(2).replace(/-/g, '')}/?adultsv2=${CFG.adults}&cabinclass=economy&currency=THB&locale=th-TH&market=TH`;


// ---------- Facebook promo link (no login) ----------
const FB_URL = 'https://www.facebook.com/share/151dMkCKJ7f/';
const FB_LOGIN_TEXT = /Log into Facebook|Log in to Facebook|เข้าสู่ระบบ Facebook|เข้าสู่ระบบบน Facebook/i;
const FB_HOST = /(^|\.)(facebook\.com|fb\.com|fb\.me|fb\.watch|fbcdn\.net|messenger\.com)$/i;
async function facebook(browser) {
  const out = { checked_at: now, url: FB_URL, status: 'ERROR', note: '', final_url: '', text: '', links: [], prices: [] };
  const page = await newPage(browser, 'th-TH');
  try {
    await page.goto(FB_URL, { timeout: 30000, waitUntil: 'domcontentloaded' });
    // wait up to 10s for redirects to settle / login wall to appear
    const t0 = Date.now(); let last = page.url(); let stable = 0;
    while (Date.now() - t0 < 10000 && stable < 3) {
      await page.waitForTimeout(1000);
      const u = page.url(); stable = (u === last) ? stable + 1 : 0; last = u;
    }
    out.final_url = page.url();
    const body = await page.innerText('body').catch(() => '');
    if (/\/(login|checkpoint|recover)\b|login\.php|[?&]next=/i.test(out.final_url) || FB_LOGIN_TEXT.test(body)) {
      out.status = 'LOGIN_REQUIRED'; out.note = 'Facebook ขอให้ล็อกอิน - ข้าม ไม่ดึงเนื้อหาโพสต์';
      return out;
    }
    if (BLOCK.test(body)) { out.status = 'BLOCKED'; out.note = 'CAPTCHA/bot block'; return out; }
    const data = await page.evaluate(() => {
      const meta = n => (document.querySelector(`meta[property="${n}"],meta[name="${n}"]`) || {}).content || '';
      const arts = [...document.querySelectorAll('[role=article],article')].map(e => e.innerText).filter(Boolean);
      const hrefs = [...document.querySelectorAll('a[href]')].map(a => a.href);
      return { og: [meta('og:title'), meta('og:description')].filter(Boolean).join('\n'), arts: arts.join('\n\n'), hrefs };
    });
    const text = (data.arts || data.og || '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 2500);
    const links = new Set();
    for (let h of data.hrefs) {
      try {
        let u = new URL(h);
        if (/(^|\.)facebook\.com$/i.test(u.hostname) && u.pathname.startsWith('/l.php') && u.searchParams.get('u')) u = new URL(u.searchParams.get('u'));
        if (/^https?:$/.test(u.protocol) && !FB_HOST.test(u.hostname)) links.add(u.origin + u.pathname + (u.search.length < 200 ? u.search : ''));
      } catch (e) {}
    }
    const hay = [text, data.og].join('\n');
    const prices = [...new Set([...hay.matchAll(/(?:฿|THB)\s?\d[\d,]*(?:\.\d+)?|\d[\d,]*(?:\.\d+)?\s?(?:บาท|THB|฿)/g)].map(m => m[0].trim()))];
    if (text.length < 40 && !links.size && !prices.length) { out.status = 'EMPTY'; out.note = 'เปิดได้แต่ไม่พบข้อความสาธารณะที่อ่านได้'; return out; }
    Object.assign(out, { status: 'READABLE', note: 'อ่านข้อความสาธารณะได้', text, links: [...links].slice(0, 20), prices: prices.slice(0, 30) });
    return out;
  } catch (e) { out.note = e.message.split('\n')[0]; return out; }
  finally { await page.context().close().catch(() => {}); console.log(`[facebook] ${out.status}${out.note ? ' - ' + out.note : ''}`); }
}


// ---------- Travelpayouts cached fares (Aviasales data API) ----------
// Cached prices from sales partners, NOT live and NOT seat-checked. Kept apart from verified (OK) prices.
const TP_BASE = 'https://api.travelpayouts.com/aviasales/v3/prices_for_dates';
const cached = [];
const TP_TOKEN = process.env.TRAVELPAYOUTS_TOKEN || '';
const TP_TOKEN_BAD = TP_TOKEN !== '' && !/^[\x21-\x7E]+$/.test(TP_TOKEN);
const tpHeaders = () => (TP_TOKEN && !TP_TOKEN_BAD ? { 'X-Access-Token': TP_TOKEN } : {});
async function tpGet(origin, dest, dep, ret) {
  const q = new URLSearchParams({ origin, destination: dest, departure_at: dep, currency: 'thb', sorting: 'price', limit: '1', one_way: ret ? 'false' : 'true' });
  if (ret) q.set('return_at', ret);
  const headers = tpHeaders();
  const res = await fetch(`${TP_BASE}?${q}`, { headers, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const j = await res.json();
  if (!j.success) throw new Error('API ไม่สำเร็จ: ' + JSON.stringify(j).slice(0, 120));
  return j.data && j.data[0];
}
async function travelpayouts() {
  if (TP_TOKEN_BAD) { add('travelpayouts_cache', 'ALL', '', '', 'ERROR', 'ค่า TRAVELPAYOUTS_TOKEN ไม่ถูกต้อง (มีตัวอักษรที่ไม่ใช่ ASCII หรือช่องว่าง) ตั้ง Secret ใหม่ด้วย token ตัวจริง ข้ามแหล่งนี้'); return; }
  const jobs = [];
  for (const o of CFG.origins) {
    jobs.push({ type: 'round_trip', o, d: 'TYO', dep: CFG.depart, ret: CFG.ret });
    jobs.push({ type: 'one_way_out', o, d: 'TYO', dep: CFG.depart });
    jobs.push({ type: 'one_way_back', o: 'TYO', d: o, dep: CFG.ret });
  }
  const seen = new Set();
  for (const j of jobs) {
    const route = `${j.o}-${j.d}`;
    try {
      const x = await tpGet(j.o, j.d, j.dep, j.ret);
      if (!x) { add('travelpayouts_cache', route, '', '', 'NO_DATA', `${j.type}: ไม่มีราคาในแคชของวันนี้`); continue; }
      const key = [j.type, x.price, x.airline, x.departure_at].join('|'); if (seen.has(key)) continue; seen.add(key);
      const item = { checked_at: now, type: j.type, route, price_thb: x.price, airline: x.airline, gate: x.gate || '', transfers: x.transfers, return_transfers: x.return_transfers, departure_at: x.departure_at, return_at: x.return_at || '', google_url: gfLink(j.o, j.d, j.dep, j.ret), book_url: aviaLink(x.link) };
      cached.push(item);
      add('travelpayouts_cache', route, '', '', 'CACHED', `${j.type}: ${x.price} THB ต่อตั๋ว สาย ${x.airline} แวะ ${x.transfers} ครั้ง ผ่าน ${x.gate || 'ไม่ระบุ'} (แคช ไม่ใช่ราคาสด)`);
    } catch (e) { add('travelpayouts_cache', route, '', '', 'ERROR', `${j.type}: ${e.message}`); }
  }
}

// ---------- Flexible-date search across Japan (cached fares) ----------
const JP = { TYO: 'โตเกียว' };
const FLEX = { minDays: 3, maxDays: 22, earliest: '2027-04-17', latest: '2027-05-09', keep: 12 };
let flex = [];
async function flexSearch() {
  if (TP_TOKEN_BAD) return;
  const jobs = []; for (const o of CFG.origins) for (const d of Object.keys(JP)) for (const [m, rm] of [['2027-04', '2027-04'], ['2027-04', '2027-05'], ['2027-05', '2027-05']]) jobs.push({ o, d, m, rm });
  const found = []; let fails = 0, lastErr = '';
  const headers = tpHeaders();
  async function one(j) {
    const q = new URLSearchParams({ origin: j.o, destination: j.d, departure_at: j.m, return_at: j.rm, currency: 'thb', sorting: 'price', limit: '20', one_way: 'false', unique: 'false' });
    try {
      const r = await fetch(`${TP_BASE}?${q}`, { headers, signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const x = await r.json(); if (!x.success) throw new Error('API ไม่สำเร็จ');
      for (const t of x.data || []) {
        const days = Math.round((new Date(t.return_at) - new Date(t.departure_at)) / 864e5);
        if (days >= FLEX.minDays && days <= FLEX.maxDays && t.departure_at.slice(0, 10) >= FLEX.earliest && t.return_at.slice(0, 10) <= FLEX.latest) found.push({ checked_at: now, price_thb: t.price, origin: j.o, dest_city: j.d, city: JP[j.d], route: `${t.origin_airport || j.o}-${t.destination_airport || j.d}`, depart: t.departure_at.slice(0, 10), return: t.return_at.slice(0, 10), days, airline: t.airline, transfers: t.transfers, return_transfers: t.return_transfers, gate: t.gate || '', google_url: gfLink(t.origin_airport || j.o, t.destination_airport || j.d, t.departure_at.slice(0, 10), t.return_at.slice(0, 10)), book_url: aviaLink(t.link) });
      }
    } catch (e) { fails++; lastErr = e.message; }
  }
  const q = jobs.slice(); await Promise.all(Array.from({ length: 5 }, async () => { while (q.length) await one(q.shift()); }));
  const seen = new Set();
  flex = found.sort((a, b) => a.price_thb - b.price_thb).filter(x => { const k = [x.route, x.depart, x.return].join(); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, FLEX.keep);
  if (fails === jobs.length) add('travelpayouts_flex', 'JP', '', '', 'ERROR', `ค้นทุกเดือนไม่สำเร็จ: ${lastErr}`);
  else if (!flex.length) add('travelpayouts_flex', 'JP', '', '', 'NO_DATA', 'ไม่มีราคาแคชไป-กลับช่วง 17 เม.ย. ถึง 9 พ.ค. 2027');
  else { const b = flex[0]; add('travelpayouts_flex', b.route, '', '', 'CACHED', `ถูกสุดทุกเดือน ${b.price_thb} THB ต่อตั๋ว ${b.city} ${b.depart} ถึง ${b.return} สาย ${b.airline} (แคช ไม่ใช่ราคาสด; ค้นพลาด ${fails}/${jobs.length})`); }
}

// ---------- main ----------
(async () => {
  const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true, args: ['--no-sandbox'] });
  for (const f of CFG.origins) for (const t of CFG.dests) await google(browser, f, t);
  await ota(browser, 'trip.com', 'BKKALL-TYO', tripUrl()); // city code: covers BKK and DMK
  for (const f of CFG.origins) await ota(browser, 'skyscanner', `${f}-TYO`, skyUrl(f));
  const promo = await facebook(browser);
  await travelpayouts();
  await flexSearch();
  await browser.close();

  fs.mkdirSync(CFG.dir, { recursive: true });
  const header = 'checked_at,source,route,per_person_thb,total_3_adults_thb,status,note\n';
  if (!fs.existsSync(CFG.csv)) fs.writeFileSync(CFG.csv, header);
  const q = s => `"${String(s).replace(/"/g, '""')}"`;
  fs.appendFileSync(CFG.csv, rows.map(r => [r.now, r.source, r.route, r.perPerson, r.total, r.status, q(r.note)].join(',')).join('\n') + '\n');

  const ok = rows.filter(r => r.status === 'OK');

  // prices.json for the dashboard (tokyo/index.html): latest run + capped history of verified prices
  let prev = {}; try { prev = JSON.parse(fs.readFileSync(CFG.json, 'utf8')); } catch (e) {}
  const history = (prev.history || []).concat(ok.map(r => ({ checked_at: r.now, source: r.source, route: r.route, per_person_thb: r.perPerson, total_thb: r.total }))).slice(-1000);
  const prevFlexKeep = rows.some(r => r.source === 'travelpayouts_flex' && r.status === 'ERROR');
  fs.writeFileSync(CFG.json, JSON.stringify({
    updated: now, threshold_per_person_thb: CFG.threshold, adults: CFG.adults, depart: CFG.depart, return: CFG.ret,
    cached: cached.length ? cached : (prev.cached || []),
    flex: (flex.length || !prevFlexKeep) ? flex : (prev.flex || []),
    promo: { ...promo, last_readable: promo.status === 'READABLE' ? promo : (prev.promo && prev.promo.last_readable) || null },
    latest: rows.map(r => ({ checked_at: r.now, source: r.source, route: r.route, per_person_thb: r.perPerson === '' ? null : r.perPerson, total_thb: r.total === '' ? null : r.total, status: r.status, note: r.note })),
    history,
  }, null, 2) + '\n');

  const hits = ok.filter(r => r.perPerson < CFG.threshold);
  console.log('\n===== สรุป =====');
  if (ok.length) { const b = ok.reduce((a, c) => c.perPerson < a.perPerson ? c : a); console.log(`ถูกสุดที่เจอจริง: ${b.source} ${b.route} ${b.perPerson} THB/คน (${b.total} รวม ${CFG.adults} คน)`); }
  else console.log('ไม่มีราคาที่ยืนยันได้ในรอบนี้ (ดู status ใน price_log.csv)');
  if (hits.length) {
    for (const h of hits) { console.log(`🚨 ALERT: ${h.source} ${h.route} ต่ำกว่า ${CFG.threshold} บาท/คน = ${h.perPerson} (รวม ${h.total})`); console.log(`::warning title=Tokyo fare below ${CFG.threshold}::${h.source} ${h.route} ${h.perPerson} THB/person`); }
    fs.writeFileSync(path.join(__dirname, 'ALERT.txt'), hits.map(h => `${now} ${h.source} ${h.route} ${h.perPerson}/pp ${h.total} total`).join('\n') + '\n');
  } else console.log(`ไม่พบราคาต่ำกว่า ${CFG.threshold} บาท/คน`);
  const cheapCache = flex.filter(x => x.price_thb < CFG.threshold);
  if (cheapCache.length) { cheapCache.forEach(x => console.log(`🚨 ALERT (แคช ยังไม่ยืนยันสด): ${x.city} ${x.route} ${x.depart} ถึง ${x.return} ${x.price_thb} THB ต่อตั๋ว`)); fs.appendFileSync(path.join(__dirname, 'ALERT.txt'), cheapCache.map(x => `${now} cache ${x.route} ${x.depart}-${x.return} ${x.price_thb}/ticket`).join('\n') + '\n'); }
})();
