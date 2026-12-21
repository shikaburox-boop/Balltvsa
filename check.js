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
const BLOCK = /captcha|verify you are human|are you a robot|unusual traffic|access denied|press\s*&\s*hold|px-captcha|ยืนยันว่าคุณเป็นมนุษย์|ไม่ใช่หุ่นยนต์|ตรวจพบการเข้าชมที่ผิดปกติ|cf-challenge|just a moment/i;
const OTHER_CCY = /\b(SGD|USD|EUR|JPY|MYR|HKD|CNY|GBP|AUD|KRW|TWD|INR)\b|S\$|US\$|€|¥/;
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
      const idx = t.search(/Duration|ระยะเวลา/);
      const body = idx >= 0 ? t.slice(idx) : t;
      const list = prices(body);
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

// ---------- generic OTA (trip.com / skyscanner) ----------
async function ota(browser, source, from, to, url) {
  const route = `${from}-${to}`;
  const page = await newPage(browser, 'th-TH');
  try {
    await page.goto(url, { timeout: 45000, waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(20000);
    const t = await page.innerText('body');
    if (BLOCK.test(t)) return add(source, route, '', '', 'BLOCKED', 'CAPTCHA/bot block ตรวจพบในหน้า');
    const hasThb = /THB|฿|บาท/.test(t);
    if (!hasThb) return add(source, route, '', '', 'ERROR', 'ไม่พบสกุลเงิน THB ในหน้า (อาจสลับเป็นสกุลอื่น) - ข้าม');
    if (OTHER_CCY.test(t)) return add(source, route, '', '', 'ERROR', 'หน้าแสดงสกุลเงินอื่นปนอยู่ - ข้ามเพื่อไม่ให้เดาราคา');
    const list = prices(t);
    if (!list.length) return add(source, route, '', '', 'ERROR', 'หน้าโหลดแต่ parse ราคา THB ไม่ได้');
    const v = Math.min(...list);
    // Basis (per person vs total) is not stated reliably on these sites; flag it, do not guess.
    add(source, route, '', '', 'UNVERIFIED', `ราคาต่ำสุดบนหน้า ${v} THB แต่ยืนยันไม่ได้ว่าเป็นต่อคนหรือรวม - ไม่นำไปคำนวณ`);
  } catch (e) { add(source, route, '', '', 'ERROR', e.message.split('\n')[0]); }
  finally { await page.context().close().catch(() => {}); }
}
const tripUrl = (f, t) => `https://th.trip.com/flights/showfare?dcity=${f.toLowerCase()}&acity=${t.toLowerCase()}&ddate=${CFG.depart}&rdate=${CFG.ret}&triptype=rt&class=y&quantity=${CFG.adults}&locale=th-TH&curr=THB`;
const skyUrl = (f, t) => `https://www.skyscanner.co.th/transport/flights/${f.toLowerCase()}/${t.toLowerCase()}/${CFG.depart.slice(2).replace(/-/g, '')}/${CFG.ret.slice(2).replace(/-/g, '')}/?adultsv2=${CFG.adults}&cabinclass=economy&currency=THB&locale=th-TH&market=TH`;

// ---------- main ----------
(async () => {
  const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true, args: ['--no-sandbox'] });
  for (const f of CFG.origins) for (const t of CFG.dests) await google(browser, f, t);
  for (const f of CFG.origins) {
    await ota(browser, 'trip.com', f, 'TYO', tripUrl(f, 'TYO'));
    await ota(browser, 'skyscanner', f, 'TYO', skyUrl(f, 'TYO'));
  }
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
  fs.writeFileSync(CFG.json, JSON.stringify({
    updated: now, threshold_per_person_thb: CFG.threshold, adults: CFG.adults, depart: CFG.depart, return: CFG.ret,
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
})();
