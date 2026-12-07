// retable-posts.js
// Regroups the tables of announcements that are ALREADY PUBLISHED.
//
// A post keeps the HTML the pipeline produced on the day it was posted, so a
// fix to the table pass (fetch-announcements.js) reaches new posts only. The
// posts already on the site still show a statement that stops part-way with
// the rest of its rows as paragraphs. Nothing is missing from them - the rows
// are all there, outside the table. This script puts them back in, using the
// same table pass, without reading any notice again.
//
//   node retable-posts.js                     DRY RUN over every announcement.
//                                             Sends nothing. Writes a report and
//                                             before/after previews to retable-out/.
//   node retable-posts.js --ids=6851,6839     the same, these posts only
//   node retable-posts.js --since=2026-09-01  the same, posts created from that day
//   node retable-posts.js --until=2026-09-01  the same, posts created before that day
//   node retable-posts.js --apply             send the changes. Asks first.
//   node retable-posts.js --apply --limit=20  send at most 20 posts
//   node retable-posts.js --restore=FILE      put back the bodies saved in a backup
//
// What a change is allowed to be - checked for every body before it is sent,
// and a body that fails ANY of these is left exactly as it is:
//   1. not one word added, and not one word lost (the only words that may go
//      are a column header that was printed a second time inside one table);
//   2. every row that is in a table today is still a row, cell for cell;
//   3. every column header (<thead>) published today is still there, unchanged;
//   4. every section band is still a band;
//   5. running the pass again on the result changes nothing.
// So a change can only MOVE loose lines into a table, join tables that were
// one statement, or turn a loose header line into a <thead>.
//
// --apply writes a backup of every body it is about to replace BEFORE the first
// request, and the backend records a revision of the post on each update, so
// there are two ways back: --restore=FILE here, or the revision list in the
// admin editor.
//
// Auth is the same chain batch-post-news.js uses: BLOG_JWT, or NEPSE_EMAIL +
// NEPSE_PASSWORD (login), or --jwt=…, or the .jwt file. Needs the admin or
// admin_news role. A dry run needs none of it.

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { retableStoredHtml, parseStoredTable, unescapeBasic } = require("./fetch-announcements.js");

// ─── Config ───
const API_BASE = "https://api.nepsetrading.com";
const TAG = "Announcement";
const PAGE_SIZE = 100;
const READ_DELAY_MS = 250;      // between list pages / single-post reads
const WRITE_DELAY_MS = 700;     // between PATCH requests
const MAX_CONSECUTIVE_FAILURES = 3;

// ─── CLI args ───
const args = process.argv.slice(2);
const getArg = (name) => {
  const a = args.find((x) => x.startsWith(`--${name}=`));
  return a ? a.split("=").slice(1).join("=").trim() : null;
};
const hasFlag = (name) => args.includes(`--${name}`);

const APPLY = hasFlag("apply");
const ASSUME_YES = hasFlag("yes");
const RESTORE_FILE = getArg("restore");
const OUT_DIR = path.resolve(__dirname, getArg("out") || "retable-out");
const ONLY_IDS = (getArg("ids") || "")
  .split(",")
  .map((s) => parseInt(s.trim(), 10))
  .filter(Number.isFinite);
const ONLY_SLUG = getArg("slug");
const SINCE_MS = getArg("since") ? Date.parse(getArg("since")) : null;
const UNTIL_MS = getArg("until") ? Date.parse(getArg("until")) : null;
const LIMIT = getArg("limit") ? parseInt(getArg("limit"), 10) : null;
const WRITE_DELAY = getArg("delay") ? parseInt(getArg("delay"), 10) : WRITE_DELAY_MS;

const LANGS = ["english_content", "nepali_content"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── HTTP ───
// Reads retry on 429 / 5xx: a list page that fails half-way through a scan
// would otherwise silently shorten the scan. Writes are never retried here -
// the caller decides, one post at a time.
async function readJson(url) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
      if (res.status !== 429 && res.status < 500) {
        throw Object.assign(new Error(`HTTP ${res.status} for ${url}`), { fatal: true });
      }
      lastErr = new Error(`HTTP ${res.status} for ${url}`);
    } catch (e) {
      if (e.fatal) throw e;
      lastErr = e;
    }
    await sleep(800 * attempt);
  }
  throw lastErr;
}

// Every announcement, bodies included. The list endpoint is cached on the
// backend, which is fine for a scan: --apply reads each post again, on its own,
// right before it writes.
async function listAnnouncements() {
  const all = [];
  for (let page = 1; ; page++) {
    const json = await readJson(
      `${API_BASE}/news?page=${page}&limit=${PAGE_SIZE}&tags=${encodeURIComponent(TAG)}`
    );
    const data = Array.isArray(json.data) ? json.data : [];
    all.push(...data);
    process.stdout.write(`\r  scanning: page ${page}/${json.total_pages || "?"}, ${all.length} posts`);
    if (data.length === 0 || (json.total_pages && page >= json.total_pages)) break;
    await sleep(READ_DELAY_MS);
  }
  process.stdout.write("\n");
  return all;
}

async function readPost(slug) {
  const json = await readJson(`${API_BASE}/news/${encodeURIComponent(slug)}`);
  return json && json.data && typeof json.data === "object" ? json.data : json;
}

// ─── What a body holds ───
// Tables are read with the SAME parser the table pass uses, so "a row" means
// here exactly what it means there, for both generations of table markup.
const SEP = "\u0001";

function describe(html) {
  const d = { tables: 0, rows: [], bands: [], theads: [], foreign: false };
  for (const block of String(html || "").split(/\n/)) {
    if (!block.startsWith("<table")) continue;
    const entries = parseStoredTable(block);
    if (!entries) {
      d.foreign = true;
      continue;
    }
    d.tables++;
    for (const e of entries) {
      if (e.pre === "row") d.rows.push(e.cells.join(SEP));
      else if (e.pre === "band") d.bands.push(e.text);
      else if (e.pre === "head") d.theads.push(e.cells.join(SEP));
    }
  }
  return d;
}

// The words of a body, markup removed. Order is deliberately ignored - moving
// a line into a table does not reorder the text, and comparing bags of words
// keeps the check independent of how cells are joined.
function words(html) {
  const text = unescapeBasic(String(html || "").replace(/<[^>]+>/g, " "));
  return text.split(/\s+/).filter(Boolean);
}

function bag(list) {
  const m = new Map();
  for (const x of list) m.set(x, (m.get(x) || 0) + 1);
  return m;
}

// a - b as a bag (counts that remain positive).
function bagMinus(a, b) {
  const out = new Map();
  for (const [k, n] of a) {
    const left = n - (b.get(k) || 0);
    if (left > 0) out.set(k, left);
  }
  return out;
}

const bagSize = (m) => [...m.values()].reduce((s, n) => s + n, 0);
const bagSample = (m, n = 8) => [...m.keys()].slice(0, n).join(" ");

// True when `needle` (a bag) is wholly inside `hay`.
function bagHas(hay, needle) {
  for (const [k, n] of needle) if ((hay.get(k) || 0) < n) return false;
  return true;
}

// ─── The check ───
// `before` is the published body, `after` what retableStoredHtml made of it.
// Returns { changed: false } when there is nothing to do, { ok: false, reason }
// when the result must not be sent, or { ok: true, … numbers … }.
function vet(before, after) {
  if (after === null) return { changed: true, ok: false, reason: "body is not this pipeline's own markup (edited by hand?)" };
  if (typeof after !== "string" || !after) return { changed: true, ok: false, reason: "table pass returned nothing" };

  const b = describe(before);
  const a = describe(after);
  if (b.foreign || a.foreign) return { changed: true, ok: false, reason: "a table is not in the pipeline's markup" };

  const gainedRows = a.rows.length - b.rows.length;
  const joinedTables = b.tables - a.tables;
  const gainedHeads = a.theads.length - b.theads.length;
  if (gainedRows === 0 && joinedTables === 0 && gainedHeads === 0) return { changed: false };

  // 1 - words
  const wb = bag(words(before));
  const wa = bag(words(after));
  const heads = a.theads.map((h) => bag(h.split(SEP).join(" ").split(/\s+/).filter(Boolean)));
  const added = bagMinus(wa, wb);
  if (bagSize(added) > 0) {
    // The one addition the table pass makes on purpose: a two-level header
    // ("Group / Bank" over "This Quarter / Previous Year") becomes one label
    // per column, so the scope word is repeated in each. Every added word must
    // be a column-header word, or the body is refused.
    const headWords = new Map();
    for (const h of heads) for (const [k, n] of h) headWords.set(k, (headWords.get(k) || 0) + n);
    if (!bagHas(headWords, added)) {
      return { changed: true, ok: false, reason: `words would be ADDED: ${bagSample(added)}` };
    }
  }
  let lost = bagMinus(wb, wa);
  let dupHeaders = 0;
  if (bagSize(lost) > 0) {
    // The one loss the table pass makes on purpose: a column header printed a
    // second time inside one table (the reprint at a page break) is dropped.
    // Explain the missing words as whole copies of a header still on the page,
    // or refuse.
    let progress = true;
    while (bagSize(lost) > 0 && progress) {
      progress = false;
      for (const h of heads) {
        if (bagSize(h) > 0 && bagHas(lost, h)) {
          lost = bagMinus(lost, h);
          dupHeaders++;
          progress = true;
          break;
        }
      }
    }
    if (bagSize(lost) > 0) {
      return { changed: true, ok: false, reason: `words would be LOST: ${bagSample(lost)}` };
    }
  }

  // 2 - published rows, cell for cell
  const lostRows = bagMinus(bag(b.rows), bag(a.rows));
  if (bagSize(lostRows) > 0) {
    const first = [...lostRows.keys()][0].split(SEP).join(" | ");
    return { changed: true, ok: false, reason: `a published row would change: ${first.slice(0, 140)}` };
  }
  // 3 - published headers
  const lostHeads = bagMinus(bag(b.theads), bag(a.theads));
  if (bagSize(lostHeads) > 0) {
    const first = [...lostHeads.keys()][0].split(SEP).join(" | ");
    return { changed: true, ok: false, reason: `a published column header would change: ${first.slice(0, 140)}` };
  }
  // 4 - published bands
  const lostBands = bagMinus(bag(b.bands), bag(a.bands));
  if (bagSize(lostBands) > 0) {
    return { changed: true, ok: false, reason: `a section band would stop being one: ${[...lostBands.keys()][0].slice(0, 140)}` };
  }
  // 5 - stable
  if (retableStoredHtml(after) !== after) {
    return { changed: true, ok: false, reason: "result is not stable (a second pass changes it again)" };
  }

  return {
    changed: true,
    ok: true,
    gainedRows,
    joinedTables,
    gainedHeads,
    dupHeaders,
    tablesBefore: b.tables,
    tablesAfter: a.tables,
    rowsBefore: b.rows.length,
    rowsAfter: a.rows.length,
  };
}

// Rows that look like a SENTENCE cut into cells - the words after its first
// number were deleted when the post was built, and no regrouping brings them
// back. Reported so those notices can be read again; never acted on.
function suspectRows(html) {
  const out = [];
  for (const key of describe(html).rows) {
    const cells = key.split(SEP);
    const values = cells.slice(1).filter(Boolean);
    const labelWords = (cells[0] || "").split(/\s+/).filter(Boolean).length;
    const tiny = values.length >= 3 && values.every((v) => /^[\d०-९]{1,2}$/.test(v));
    if ((tiny && labelWords >= 5) || labelWords >= 30) out.push(cells.join(" | ").slice(0, 200));
  }
  return out;
}

// ─── One post ───
function planPost(post) {
  const plan = { id: post.id, slug: post.slug, createdAt: post.createdAt, bodies: {}, patch: {}, refused: [], suspects: [] };
  for (const lang of LANGS) {
    const before = post[lang];
    if (typeof before !== "string" || !before.trim()) continue;
    plan.suspects.push(...suspectRows(before));
    const after = retableStoredHtml(before);
    const v = vet(before, after);
    if (!v.changed) continue;
    if (!v.ok) {
      plan.refused.push({ lang, reason: v.reason });
      continue;
    }
    plan.bodies[lang] = { before, after, ...v };
    plan.patch[lang] = after;
  }
  plan.suspects = [...new Set(plan.suspects)];
  return plan;
}

const willChange = (plan) => Object.keys(plan.patch).length > 0;

function wanted(post) {
  if (ONLY_IDS.length && !ONLY_IDS.includes(Number(post.id))) return false;
  if (ONLY_SLUG && post.slug !== ONLY_SLUG) return false;
  const t = Date.parse(post.createdAt);
  if (SINCE_MS !== null && Number.isFinite(t) && t < SINCE_MS) return false;
  if (UNTIL_MS !== null && Number.isFinite(t) && t >= UNTIL_MS) return false;
  return true;
}

// ─── Report ───
// One <tr> per line so a text diff of before / after is readable.
const pretty = (html) =>
  String(html)
    .replace(/<\/tr>/g, "</tr>\n")
    .replace(/<tbody>/g, "<tbody>\n")
    .replace(/<\/thead>/g, "</thead>\n");

const PREVIEW_CSS =
  "body{font:14px/1.5 system-ui,sans-serif;margin:0;background:#f4f5f7;color:#111}" +
  "header{padding:12px 20px;background:#111;color:#fff}header small{opacity:.7}" +
  ".cols{display:grid;grid-template-columns:1fr 1fr;gap:16px;padding:16px}" +
  ".col{background:#fff;border:1px solid #d9dce1;border-radius:8px;padding:16px;overflow:auto}" +
  ".col h2{margin:0 0 12px;font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:#555}" +
  "table{border-collapse:collapse;margin:10px 0;font-size:13px}" +
  "td,th{border:1px solid #c9ccd2;padding:4px 8px;text-align:left}th{background:#eef0f3}" +
  "p{margin:6px 0}@media(max-width:900px){.cols{grid-template-columns:1fr}}";

function previewPage(plan, lang) {
  const b = plan.bodies[lang];
  return (
    `<!doctype html><meta charset="utf-8"><title>${plan.id} ${lang}</title><style>${PREVIEW_CSS}</style>` +
    `<header><strong>Post ${plan.id}</strong> - ${lang} - <small>${plan.slug}</small><br>` +
    `<small>rows in tables ${b.rowsBefore} -> ${b.rowsAfter}, tables ${b.tablesBefore} -> ${b.tablesAfter}` +
    `${b.gainedHeads ? `, column headers +${b.gainedHeads}` : ""}</small></header>` +
    `<div class="cols"><div class="col"><h2>Published now</h2>${b.before}</div>` +
    `<div class="col"><h2>After</h2>${b.after}</div></div>`
  );
}

function writeReport(plans, scanned) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const changing = plans.filter(willChange);
  const refused = plans.filter((p) => p.refused.length > 0);
  const suspects = plans.filter((p) => p.suspects.length > 0);

  let rows = 0, joined = 0, heads = 0, bodies = 0, dup = 0;
  for (const p of changing) {
    for (const lang of Object.keys(p.bodies)) {
      const b = p.bodies[lang];
      bodies++;
      rows += b.gainedRows;
      joined += b.joinedTables;
      heads += b.gainedHeads;
      dup += b.dupHeaders;
      fs.writeFileSync(path.join(OUT_DIR, `${p.id}.${lang}.before.html`), pretty(b.before), "utf8");
      fs.writeFileSync(path.join(OUT_DIR, `${p.id}.${lang}.after.html`), pretty(b.after), "utf8");
      fs.writeFileSync(path.join(OUT_DIR, `${p.id}.${lang}.preview.html`), previewPage(p, lang), "utf8");
    }
  }

  const lines = [];
  lines.push(`Announcements scanned : ${scanned}`);
  lines.push(`Posts that would change: ${changing.length}  (${bodies} bodies)`);
  lines.push(`  rows moved into a table : +${rows}`);
  lines.push(`  tables rejoined         : ${joined}`);
  lines.push(`  column headers gained   : +${heads}`);
  if (dup) lines.push(`  repeated headers dropped: ${dup}`);
  lines.push(`Posts with a body REFUSED (left untouched): ${refused.length}`);
  lines.push(`Posts with a row that looks like a cut sentence (needs the notice read again): ${suspects.length}`);
  lines.push("");

  const byGain = changing
    .map((p) => ({
      p,
      gain: Object.values(p.bodies).reduce((s, b) => s + b.gainedRows, 0),
    }))
    .sort((x, y) => y.gain - x.gain);
  lines.push("--- posts that would change (rows gained, id, slug) ---");
  for (const { p, gain } of byGain) {
    lines.push(`  +${String(gain).padStart(4)}  ${String(p.id).padStart(5)}  ${p.slug}`);
  }
  lines.push("");

  const reasons = new Map();
  for (const p of refused) for (const r of p.refused) {
    const key = r.reason.replace(/:.*$/, "");
    reasons.set(key, (reasons.get(key) || 0) + 1);
  }
  lines.push("--- refused, by reason ---");
  for (const [k, n] of [...reasons].sort((x, y) => y[1] - x[1])) lines.push(`  ${String(n).padStart(4)}  ${k}`);
  lines.push("");
  lines.push("--- refused, each ---");
  for (const p of refused) for (const r of p.refused) {
    lines.push(`  ${String(p.id).padStart(5)} ${r.lang.padEnd(15)} ${r.reason}`);
  }
  lines.push("");
  lines.push("--- rows that look like a cut sentence ---");
  for (const p of suspects) {
    lines.push(`  ${p.id}  ${p.slug}`);
    for (const s of p.suspects.slice(0, 3)) lines.push(`        ${s}`);
  }

  const text = lines.join("\n") + "\n";
  fs.writeFileSync(path.join(OUT_DIR, "report.txt"), text, "utf8");
  fs.writeFileSync(
    path.join(OUT_DIR, "report.json"),
    JSON.stringify(
      plans.filter((p) => willChange(p) || p.refused.length || p.suspects.length).map((p) => ({
        id: p.id,
        slug: p.slug,
        createdAt: p.createdAt,
        change: Object.fromEntries(
          Object.entries(p.bodies).map(([lang, b]) => [
            lang,
            {
              rowsBefore: b.rowsBefore,
              rowsAfter: b.rowsAfter,
              tablesBefore: b.tablesBefore,
              tablesAfter: b.tablesAfter,
              headersGained: b.gainedHeads,
              repeatedHeadersDropped: b.dupHeaders,
            },
          ])
        ),
        refused: p.refused,
        suspects: p.suspects,
      })),
      null,
      2
    ),
    "utf8"
  );

  console.log("\n" + lines.slice(0, 8).join("\n"));
  console.log(`\nFull report : ${path.join(OUT_DIR, "report.txt")}`);
  console.log(`Previews    : ${OUT_DIR}${path.sep}<id>.<language>.preview.html  (open in a browser)`);
  return changing;
}

// ─── Auth (same chain as batch-post-news.js) ───
async function loginForJwt(email, password) {
  const res = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`login failed: HTTP ${res.status} ${JSON.stringify(json).slice(0, 200)}`);
  if (json.requires_mfa) {
    throw new Error("login returned requires_mfa - this account cannot be used headlessly. Supply BLOG_JWT instead.");
  }
  if (!json.access_token) throw new Error("login response had no access_token");
  return json.access_token;
}

async function getJwt() {
  if (process.env.BLOG_JWT) return process.env.BLOG_JWT;
  if (process.env.NEPSE_EMAIL && process.env.NEPSE_PASSWORD) {
    return loginForJwt(process.env.NEPSE_EMAIL, process.env.NEPSE_PASSWORD);
  }
  if (getArg("jwt")) return getArg("jwt");
  const jwtFile = path.join(__dirname, ".jwt");
  if (fs.existsSync(jwtFile)) {
    const tok = fs.readFileSync(jwtFile, "utf8").trim();
    if (tok) return tok;
  }
  throw new Error(
    "no credentials: set BLOG_JWT, or NEPSE_EMAIL and NEPSE_PASSWORD, or pass --jwt=…, or put a token in .jwt"
  );
}

async function requireEditor(jwt) {
  const res = await fetch(`${API_BASE}/auth/me`, { headers: { Authorization: `Bearer ${jwt}` } });
  if (res.status === 401) throw new Error("the token is invalid or expired");
  if (!res.ok) throw new Error(`/auth/me returned HTTP ${res.status}`);
  const me = await res.json().catch(() => ({}));
  const roles = me.roles || (me.data && me.data.roles) || [];
  if (!roles.includes("admin") && !roles.includes("admin_news")) {
    throw new Error(`this user lacks the admin / admin_news role (roles: ${JSON.stringify(roles)})`);
  }
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) =>
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    })
  );
}

async function patchPost(slug, body, jwt) {
  const res = await fetch(`${API_BASE}/news/${encodeURIComponent(slug)}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw Object.assign(new Error(`HTTP ${res.status} ${text.slice(0, 160)}`), { status: res.status });
  }
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");

// ─── Apply ───
async function apply(changing) {
  if (LIMIT !== null && Number.isFinite(LIMIT)) changing = changing.slice(0, LIMIT);
  if (changing.length === 0) {
    console.log("\nNothing to apply.");
    return;
  }

  const jwt = await getJwt();
  await requireEditor(jwt);

  // Read every post again, on its own, and plan from THAT body. The scan came
  // from a cached list; an editor may have touched the post since. The backup
  // is taken from these fresh reads and written before anything is sent.
  console.log(`\nReading ${changing.length} posts again before writing ...`);
  const fresh = [];
  for (let i = 0; i < changing.length; i++) {
    const post = await readPost(changing[i].slug);
    const plan = planPost(post);
    if (willChange(plan)) fresh.push({ post, plan });
    process.stdout.write(`\r  ${i + 1}/${changing.length}`);
    await sleep(READ_DELAY_MS);
  }
  process.stdout.write("\n");
  if (fresh.length === 0) {
    console.log("Nothing left to apply (already done?).");
    return;
  }

  const backupFile = path.join(__dirname, `retable-backup-${stamp()}.json`);
  fs.writeFileSync(
    backupFile,
    JSON.stringify(
      fresh.map(({ post, plan }) => ({
        id: post.id,
        slug: post.slug,
        // only the bodies this run replaces
        ...Object.fromEntries(Object.keys(plan.patch).map((lang) => [lang, post[lang]])),
      })),
      null,
      2
    ),
    "utf8"
  );
  console.log(`Backup written: ${backupFile}`);

  if (!ASSUME_YES) {
    const answer = await ask(`\nType  APPLY ${fresh.length}  to rewrite ${fresh.length} published posts: `);
    if (answer !== `APPLY ${fresh.length}`) {
      console.log("Aborted. Nothing was sent.");
      return;
    }
  }

  const done = [];
  const unverified = [];
  const failed = [];
  let streak = 0;
  for (let i = 0; i < fresh.length; i++) {
    const { plan } = fresh[i];
    const label = `[${i + 1}/${fresh.length}] ${plan.id} ${plan.slug.slice(0, 50)}`;
    try {
      await patchPost(plan.slug, plan.patch, jwt);
      // Read back. The update clears the post's cache entry, so the next read
      // should be the stored value - but the API runs on several pods, each
      // with its own short-lived copy, so give it a few tries before calling
      // it unconfirmed. An accepted PATCH with a stale read-back is NOT a
      // failure: the write was accepted, only the confirmation is missing.
      let confirmed = false;
      for (let attempt = 0; attempt < 3 && !confirmed; attempt++) {
        if (attempt > 0) await sleep(1500);
        const now = await readPost(plan.slug);
        confirmed = Object.keys(plan.patch).every((lang) => now[lang] === plan.patch[lang]);
      }
      if (confirmed) {
        console.log(`  ok    ${label}`);
      } else {
        console.log(`  sent  ${label} - accepted, read-back still shows the old body (cache)`);
        unverified.push(plan.id);
      }
      done.push(plan.id);
      streak = 0;
    } catch (e) {
      console.log(`  FAIL  ${label} - ${e.message}`);
      failed.push({ id: plan.id, slug: plan.slug, error: e.message });
      streak++;
      if (e.status === 401 || e.status === 403) {
        console.log("Stopping: not authorised.");
        break;
      }
      if (streak >= MAX_CONSECUTIVE_FAILURES) {
        console.log(`Stopping: ${streak} failures in a row.`);
        break;
      }
    }
    if (i < fresh.length - 1) await sleep(WRITE_DELAY);
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(OUT_DIR, `applied-${stamp()}.json`),
    JSON.stringify({ backupFile, done, unverified, failed }, null, 2),
    "utf8"
  );
  console.log(`\nRewritten: ${done.length}   failed: ${failed.length}   of ${fresh.length}`);
  if (unverified.length) {
    console.log(
      `${unverified.length} were accepted but not confirmed on read-back. Run the dry run again in a few ` +
        "minutes: a post that took the change shows no change."
    );
  }
  console.log(`To undo:  node retable-posts.js --restore=${path.basename(backupFile)}`);
  console.log("A run can be repeated safely: a post that is already regrouped shows no change.");
  if (failed.length) process.exitCode = 1;
}

// ─── Restore ───
async function restore(file) {
  const full = path.resolve(__dirname, file);
  const items = JSON.parse(fs.readFileSync(full, "utf8"));
  if (!Array.isArray(items) || items.length === 0) throw new Error("backup file holds no posts");
  const jwt = await getJwt();
  await requireEditor(jwt);
  if (!ASSUME_YES) {
    const answer = await ask(`Type  RESTORE ${items.length}  to put back ${items.length} posts from ${path.basename(full)}: `);
    if (answer !== `RESTORE ${items.length}`) {
      console.log("Aborted. Nothing was sent.");
      return;
    }
  }
  let ok = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const body = Object.fromEntries(LANGS.filter((l) => typeof it[l] === "string").map((l) => [l, it[l]]));
    try {
      await patchPost(it.slug, body, jwt);
      console.log(`  ok    [${i + 1}/${items.length}] ${it.id} ${it.slug}`);
      ok++;
    } catch (e) {
      console.log(`  FAIL  [${i + 1}/${items.length}] ${it.id} ${it.slug} - ${e.message}`);
      if (e.status === 401 || e.status === 403) break;
    }
    if (i < items.length - 1) await sleep(WRITE_DELAY);
  }
  console.log(`\nRestored ${ok} of ${items.length}.`);
  if (ok !== items.length) process.exitCode = 1;
}

// ─── Main ───
async function main() {
  if (RESTORE_FILE) return restore(RESTORE_FILE);

  console.log(`\nRegroup tables of published announcements - ${APPLY ? "APPLY" : "DRY RUN (nothing is sent)"}\n`);

  let posts;
  if (ONLY_SLUG) posts = [await readPost(ONLY_SLUG)];
  else posts = (await listAnnouncements()).filter(wanted);

  const plans = posts.map(planPost);
  const changing = writeReport(plans, posts.length);

  if (!APPLY) {
    console.log("\nDry run only. Review the report and a few previews, then run again with --apply.");
    return;
  }
  await apply(changing);
}

main().catch((e) => {
  console.error("\nFatal:", e.message);
  process.exit(1);
});
