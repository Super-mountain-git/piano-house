// 콩쿨(kongkool.com) + 음악계 구인(lessoninfo.co.kr) 수집기
// 실행: node scrape.mjs  →  data.json 갱신
// 두 사이트 모두 첫 접속 때 자바스크립트로 쿠키를 만드는 확인 페이지가 있어서,
// 실제 브라우저(Playwright Chromium)로 한 번 열어 일반 방문자처럼 접속한 뒤 목록을 읽습니다.
import { chromium } from 'playwright';
import fs from 'node:fs';

const DATA_FILE = new URL('./data.json', import.meta.url);
const MAX_PER_BOARD = 150;          // 게시판별로 보관할 최근 글 수
const CONTEST_PAGES = 2;            // 콩쿨 '최신등록순' 몇 페이지까지 읽을지 (1페이지=15개)

const JOB_BOARDS = {
  '피아노강사·음악학원': '/music-jobs',
  '종교계': '/worship-jobs',
  '방과후·늘봄': '/board/board.php?board_code=20130529164321_7227&code=20170307205423_8969&bo_table=20170316171033_6494',
  '음악단체·기관': '/institution-jobs',
  '업체용': '/company-jobs',
};

// ---------- 페이지 안에서 실행되는 함수들 ----------
async function readContests(pages) {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const clean = s => (s || '').replace(/\s+/g, ' ').trim();
  const out = [];
  for (let p = 1; p <= pages; p++) {
    const html = await (await fetch(`/contest?bo_table=contest&sort_type=latest&page=${p}`)).text();
    const d = new DOMParser().parseFromString(html, 'text/html');
    for (const c of d.querySelectorAll('.contest-card-b[data-wr-id]')) {
      const info = {};
      c.querySelectorAll('.info-item').forEach(i => {
        info[clean(i.querySelector('.info-label')?.textContent)] = clean(i.querySelector('.info-val')?.textContent);
      });
      const id = c.dataset.wrId;
      out.push({
        id,
        title: clean(c.querySelector('.card-title')?.textContent),
        period: info['대회'] || '',
        place: info['장소'] || '',
        target: info['대상'] || '',
        deadline: clean(c.querySelector('.deadline-date .date')?.textContent).replace('접수마감', '').trim(),
        thumb: c.querySelector('img')?.src || '',
        url: `https://www.kongkool.com/contest/${id}`,
      });
    }
    await sleep(1500);
  }
  return out;
}

async function readJobs({ boards, maxPerBoard }) {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const clean = s => (s || '').replace(/\s+/g, ' ').trim();
  const out = {};
  for (const [cat, path] of Object.entries(boards)) {
    const base = new URL(path, location.origin);
    const html = await (await fetch(base)).text();
    const d = new DOMParser().parseFromString(html, 'text/html');
    out[cat] = [...d.querySelectorAll('#tableList tr[data-row]')].slice(0, maxPerBoard).map(tr => {
      const a = tr.querySelector('a.li-subject') || tr.querySelector('td a');
      // 지역이 여러 개면 <br>로 나뉘어 있음 → 쉼표로 합치기
      const areas = [...tr.querySelectorAll('.li-area')]
        .flatMap(s => s.innerHTML.split(/<br\s*\/?>/i))
        .map(h => clean(h.replace(/<[^>]+>/g, ''))).filter(Boolean);
      return {
        id: tr.dataset.row,
        title: clean(a?.querySelector('span')?.textContent || a?.textContent),
        area: areas.join(', '),
        date: clean(tr.querySelector('.--date')?.textContent),
        url: a ? new URL(a.getAttribute('href'), base).href : base.href,
      };
    }).filter(x => x.title);
    await sleep(1500);
  }
  return out;
}

// ---------- 실행 ----------
const prev = fs.existsSync(DATA_FILE) ? JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) : null;
const firstRun = !prev;
const firstSeen = new Map([...(prev?.contests || []), ...(prev?.jobs || [])].map(x => [x.key, x.firstSeen]));
const now = new Date().toISOString();
// firstSeen: 이 수집기가 그 글을 처음 본 시각. 첫 실행 때 이미 있던 글은 null(=새 글 아님)
// 사이트 한쪽이 실패했던 회차 다음에도 기존 글이 '새 글'로 잘못 뜨지 않도록, 그 사이트의 첫 성공 전까지는 null로 둠
const stamp = (x, baseline) => ({ ...x, firstSeen: firstSeen.has(x.key) ? firstSeen.get(x.key) : (baseline ? null : now) });
const errors = [];

const browser = await chromium.launch();
const ctx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
const page = await ctx.newPage();

async function openSite(url, readySelector) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector(readySelector, { timeout: 60000 }); // 확인 페이지를 지나 실제 목록이 뜰 때까지
}

let contests = prev?.contests || [];
try {
  await openSite('https://www.kongkool.com/contest', '.contest-card-b');
  const raw = await page.evaluate(readContests, CONTEST_PAGES);
  if (!raw.length) throw new Error('콩쿨 목록이 비어 있음 (사이트 구조 변경?)');
  const seen = new Set();
  contests = raw.map(x => ({ ...x, key: `contest:${x.id}` }))
    .filter(x => !seen.has(x.key) && seen.add(x.key)).map(x => stamp(x, firstRun || !contests.length));
} catch (e) { errors.push(`kongkool: ${e.message}`); }

let jobs = prev?.jobs || [];
try {
  await openSite('https://www.lessoninfo.co.kr/music-jobs', '#tableList');
  const raw = await page.evaluate(readJobs, { boards: JOB_BOARDS, maxPerBoard: MAX_PER_BOARD });
  const list = Object.entries(raw).flatMap(([cat, items]) =>
    items.map(x => ({ ...x, category: cat, key: `job:${cat}:${x.id}` })));
  if (!list.length) throw new Error('구인 목록이 비어 있음 (사이트 구조 변경?)');
  jobs = list.map(x => stamp(x, firstRun || !jobs.length));
} catch (e) { errors.push(`lessoninfo: ${e.message}`); }

await browser.close();

fs.writeFileSync(DATA_FILE, JSON.stringify({ updatedAt: now, errors, contests, jobs }, null, 1));
const newCount = [...contests, ...jobs].filter(x => x.firstSeen === now).length;
console.log(`콩쿨 ${contests.length}건, 구인 ${jobs.length}건, 새 글 ${newCount}건`);
if (errors.length) { console.error(errors.join('\n')); }
if (errors.length === 2) process.exit(1); // 둘 다 실패하면 Actions에 실패로 표시
