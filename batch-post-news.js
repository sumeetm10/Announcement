// batch-post-news.js
// Posts news-to-post.json items to the NEPSE backend /news API.
// Asks for confirmation TWICE before sending anything.

const fs = require("fs");
const path = require("path");
const readline = require("readline");

// ─── Config ───
const API_BASE = "https://api.nepsetrading.com";
const DEFAULT_FILE = path.join(__dirname, "news-to-post.json");
const DELAY_MS = 800;

// ─── CLI args ───
const args = process.argv.slice(2);
const getArg = (name) => {
  const a = args.find((a) => a.startsWith(`--${name}=`));
  return a ? a.split("=").slice(1).join("=") : null;
};
const hasFlag = (name) => args.includes(`--${name}`);

const filePath = getArg("file") || DEFAULT_FILE;
const dryRun = hasFlag("dry-run");
const delay = parseInt(getArg("delay") || DELAY_MS, 10);
// --auto: bypass both confirmation prompts. Intended for use by
// auto-post-announcements.js running under Windows Task Scheduler — where
// stdin isn't a TTY and the script needs to run unattended.
// Implies the caller has already done any human review they wanted to do.
const autoMode = hasFlag("auto");

// ─── Interactive prompt (single shared readline) ───
let _rl;
function getRL() {
  if (!_rl) _rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return _rl;
}
function closeRL() {
  if (_rl) { _rl.close(); _rl = null; }
}
function prompt(q) {
  return new Promise((r) => getRL().question(q, (a) => r(a.trim())));
}

// Programmatic login — POST /auth/login with email + password.
//
// The pasted-cookie JWT is a recurring single point of failure: it expires
// silently, stages 1-2 of the pipeline keep succeeding, and only the post step
// dies (see the vault note "Announcement pipeline silently stops posting when
// the .jwt expires"). Under GitHub Actions nobody is watching the log, so a
// static token is not viable. Logging in per run mints a fresh token every time.
//
// Returns {"status":"success","access_token":"..."} when the account has MFA
// off, or {"requires_mfa":true,"pending_token":"..."} when it is on. Since
// 2026-11-19 the poster account has an authenticator, so the second case is
// answered with a code computed from NEPSE_TOTP_SECRET (the same base32 secret
// the authenticator app holds) via POST /auth/mfa/verify.

// RFC 6238 TOTP: SHA1, 6 digits, 30 s step - what Google Authenticator and the
// backend's totp-rs both use.
function totpCode(secretB32, stepOffset = 0) {
  const crypto = require("crypto");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = String(secretB32).toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = "";
  for (const ch of clean) bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  const counter = Math.floor(Date.now() / 1000 / 30) + stepOffset;
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac("sha1", Buffer.from(bytes)).update(msg).digest();
  const o = h[h.length - 1] & 0x0f;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1000000).padStart(6, "0");
}

async function answerMfa(pendingToken) {
  const secret = process.env.NEPSE_TOTP_SECRET;
  if (!secret) {
    throw new Error(
      "login returned requires_mfa — the poster account has an authenticator. " +
        "Set the NEPSE_TOTP_SECRET secret (the account's authenticator key)."
    );
  }
  // A code is burned for ~90 s once used, so if another job (Insights) just
  // logged in with the same code, wait for the next 30 s step and try again.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 31000));
    const res = await fetch(`${API_BASE}/auth/mfa/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pending_token: pendingToken, code: totpCode(secret) }),
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok && json.access_token) return json.access_token;
    if (res.status !== 401 && res.status !== 400) {
      throw new Error(`mfa verify failed: HTTP ${res.status} ${JSON.stringify(json).slice(0, 200)}`);
    }
    console.log(`   authenticator code refused (HTTP ${res.status}), retrying on the next code`);
  }
  throw new Error("mfa verify refused 3 codes - check NEPSE_TOTP_SECRET and the runner clock");
}

async function loginForJwt(email, password) {
  const res = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      `login failed: HTTP ${res.status} ${JSON.stringify(json).slice(0, 200)}`
    );
  }
  if (json.requires_mfa) {
    console.log("   account has an authenticator - answering with NEPSE_TOTP_SECRET");
    return await answerMfa(json.pending_token);
  }
  const token = json.access_token;
  if (!token) throw new Error(`login response had no access_token: ${JSON.stringify(json).slice(0, 200)}`);
  return token;
}

// ─── JWT chain: env → login → --jwt=... → .jwt file → prompt ───
async function getJwt() {
  if (process.env.BLOG_JWT) {
    console.log("🔑 Using JWT from BLOG_JWT env var");
    return process.env.BLOG_JWT;
  }
  // Ahead of the .jwt file so CI never silently falls back to a stale token
  // that happens to be sitting on disk.
  if (process.env.NEPSE_EMAIL && process.env.NEPSE_PASSWORD) {
    console.log("🔑 Logging in as", process.env.NEPSE_EMAIL, "for a fresh JWT");
    return await loginForJwt(process.env.NEPSE_EMAIL, process.env.NEPSE_PASSWORD);
  }
  const cliJwt = getArg("jwt");
  if (cliJwt) {
    console.log("🔑 Using JWT from --jwt arg");
    return cliJwt;
  }
  const jwtFile = path.join(__dirname, ".jwt");
  if (fs.existsSync(jwtFile)) {
    const tok = fs.readFileSync(jwtFile, "utf-8").trim();
    if (tok) {
      console.log("🔑 Using JWT from .jwt file");
      return tok;
    }
  }
  const answer = await prompt(
    "🔑 Paste your JWT (browser DevTools > Application > Cookies > jwt): "
  );
  const tok = answer.trim();
  fs.writeFileSync(jwtFile, tok, "utf-8");
  console.log("   Saved to .jwt for next run");
  return tok;
}

// ─── Build JSON body matching Rust CreateNewsDto ───
// Required (String): author_name, nepali_title, nepali_summary, nepali_content,
//                    english_title, english_summary, english_content
// Required (Vec<String>): tags
// Optional: thumb_nail (backend uses unwrap_or_default() — see news.rs:55),
//           insider (bool)
function buildJsonBody(news) {
  const body = {
    author_name: String(news.author_name ?? ""),
    english_title: String(news.english_title ?? ""),
    english_summary: String(news.english_summary ?? ""),
    english_content: String(news.english_content ?? ""),
    nepali_title: String(news.nepali_title ?? ""),
    nepali_summary: String(news.nepali_summary ?? ""),
    nepali_content: String(news.nepali_content ?? ""),
    tags: Array.isArray(news.tags) ? news.tags.map(String) : [],
    thumb_nail: String(news.thumbnail_url ?? ""),
  };
  return body;
}

// ─── Post one news item ───
async function postOne(news, jwt, index, total) {
  const titleDisplay = news.english_title || news.nepali_title || "(untitled)";
  const label = `[${index}/${total}] "${titleDisplay.substring(0, 60)}..."`;

  if (dryRun) {
    console.log(`✅ ${label} — DRY RUN (skipped)`);
    return { ok: true, title: titleDisplay };
  }

  const body = buildJsonBody(news);
  // Taken BEFORE the request so a record that predates it cannot be one this
  // call created. See the ON CONFLICT check below.
  const postedAtMs = Date.now();
  const res = await fetch(`${API_BASE}/news`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${jwt}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  let json;
  try {
    json = await res.json();
  } catch {
    json = { raw: await res.text().catch(() => "") };
  }

  if (!res.ok) {
    console.log(
      `❌ ${label} — status:${res.status} ${JSON.stringify(json).substring(0, 150)}`
    );
    return { ok: false, error: json, title: titleDisplay, status: res.status };
  }

  const slug = json?.news?.slug || json?.data?.slug || "?";
  const id = json?.news?.id || json?.data?.id || "?";

  // The backend inserts with `ON CONFLICT (slug) DO NOTHING` and then re-fetches
  // the existing row "so the response shape is consistent" (socials/news.rs:272).
  // A duplicate slug therefore comes back as HTTP 200 carrying SOMEONE ELSE'S
  // record, and this poster used to print a tick for it, cache the source URL as
  // done, and move on — so the notice was never published and could never be
  // retried. It happened on 2026-09-28: a new Suryodaya Womi Laghubitta 35-day
  // notice returned id 5326, created 2026-07-15. These notices recur with
  // identical titles, so the slug collides every time.
  //
  // The POST response carries only {id, author_name, slug, status} — no
  // timestamp — so read the record back. A row created before we sent the
  // request cannot be the row we just created; 60s absorbs clock skew.
  if (slug && slug !== "?") {
    try {
      const check = await fetch(`${API_BASE}/news/${encodeURIComponent(slug)}`);
      if (check.ok) {
        const rec = await check.json().catch(() => ({}));
        const createdAt = rec?.data?.createdAt || rec?.createdAt || null;
        const createdMs = createdAt ? Date.parse(createdAt) : NaN;
        if (Number.isFinite(createdMs) && createdMs < postedAtMs - 60_000) {
          console.log(
            `❌ ${label} — SLUG COLLISION: backend returned pre-existing ID:${id} ` +
              `(created ${createdAt}) for slug:${slug}. Nothing was published.`
          );
          return {
            ok: false,
            collision: true,
            id,
            slug,
            title: titleDisplay,
            error: {
              reason: "slug collision",
              existingId: id,
              existingCreatedAt: createdAt,
            },
          };
        }
      }
    } catch {
      // Read-back is a SAFETY NET, not a gate. If it fails we keep the original
      // success rather than inventing a failure for a post that may have worked.
    }
  }

  console.log(`✅ ${label} — ID:${id} | slug:${slug}`);
  return { ok: true, id, slug, title: titleDisplay };
}

// ─── Show preview table ───
function printPreview(items) {
  console.log(`\n${"─".repeat(72)}`);
  console.log(`PREVIEW: ${items.length} news item(s) to post`);
  console.log("─".repeat(72));
  items.forEach((n, i) => {
    const t = n.english_title || n.nepali_title || "(untitled)";
    const cat = n._internal_category || "-";
    const img = n.thumbnail_url ? "img" : " - ";
    const tags = Array.isArray(n.tags) ? n.tags.join(",") : "";
    console.log(`${String(i + 1).padStart(2)}. [${img}] [${cat}] ${t.substring(0, 55)}`);
    console.log(`     tags: ${tags}`);
  });
  console.log("─".repeat(72));
}

// ─── Main ───
async function main() {
  console.log("\n📰 News Batch Poster\n");

  if (!fs.existsSync(filePath)) {
    console.error(`❌ File not found: ${filePath}`);
    console.error(`   Run "node fetch-news.js" first.`);
    process.exit(1);
  }

  let items;
  try {
    items = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch (e) {
    console.error(`❌ Invalid JSON: ${e.message}`);
    process.exit(1);
  }
  if (!Array.isArray(items) || items.length === 0) {
    console.error("❌ news-to-post.json must be a non-empty array");
    process.exit(1);
  }

  console.log(`📄 Loaded ${items.length} item(s) from ${path.basename(filePath)}`);
  if (dryRun) console.log("🔍 DRY RUN mode — no API calls will be made");

  // ─── PREVIEW + FIRST CONFIRMATION ───
  printPreview(items);
  if (autoMode) {
    console.log(`\n[auto] Skipping both confirmations (--auto). Proceeding to post ${items.length} item(s).`);
  } else {
    const c1 = (await prompt(
      `\n❓ CONFIRM 1/2: Does the preview look correct? (yes/no): `
    )).toLowerCase();
    if (c1 !== "yes" && c1 !== "y") {
      console.log("Aborted at confirmation 1. Nothing was posted.");
      process.exit(0);
    }

    // ─── SECOND CONFIRMATION ───
    const c2 = await prompt(
      `❓ CONFIRM 2/2: Type 'POST ${items.length}' exactly to publish all ${items.length} news items: `
    );
    if (c2 !== `POST ${items.length}`) {
      console.log("Aborted at confirmation 2. Nothing was posted.");
      process.exit(0);
    }
  }

  // ─── JWT ───
  const jwt = dryRun ? "dry-run" : await getJwt();

  if (!dryRun) {
    console.log("🔄 Validating JWT against /auth/me ...");
    const testRes = await fetch(`${API_BASE}/auth/me`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    if (testRes.status === 401) {
      console.error("❌ JWT is invalid or expired.");
      console.error("   1) Log into https://nepsetrading.com in your browser");
      console.error("   2) DevTools > Application > Cookies > copy the 'jwt' value");
      console.error("   3) Overwrite the .jwt file in this folder, OR delete .jwt and re-run");
      process.exit(1);
    }
    if (testRes.status >= 400) {
      console.error(`❌ /auth/me returned status ${testRes.status}`);
      process.exit(1);
    }
    // Check role: POST /news requires 'admin' or 'admin_news'
    try {
      const me = await testRes.json();
      const roles = me?.roles || me?.data?.roles || [];
      const ok = roles.includes("admin") || roles.includes("admin_news");
      if (!ok) {
        console.error(
          `❌ Your user is authenticated but lacks 'admin' or 'admin_news' role (roles: ${JSON.stringify(roles)}).`
        );
        console.error("   Ask an admin to grant you the 'admin_news' role.");
        process.exit(1);
      }
    } catch {
      // fall through — role check is best-effort
    }
    console.log("✅ JWT valid\n");
  }

  // No more prompts needed — release stdin
  closeRL();

  // ─── Post ───
  const results = [];
  for (let i = 0; i < items.length; i++) {
    const r = await postOne(items[i], jwt, i + 1, items.length);
    results.push(r);
    if (i < items.length - 1 && !dryRun) {
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  // ─── Summary ───
  const ok = results.filter((r) => r.ok).length;
  const fail = results.filter((r) => !r.ok).length;
  console.log(`\n${"─".repeat(60)}`);
  console.log(`✅ Posted: ${ok}  |  ❌ Failed: ${fail}  |  Total: ${results.length}`);
  if (fail > 0) {
    console.log("\nFailed:");
    results
      .filter((r) => !r.ok)
      .forEach((r) =>
        console.log(
          `  - [${r.status || "?"}] ${r.title.substring(0, 60)}: ${JSON.stringify(
            r.error
          ).substring(0, 100)}`
        )
      );
  }
  if (ok > 0 && !dryRun) {
    console.log("\nPosted:");
    results
      .filter((r) => r.ok)
      .forEach((r) => console.log(`  ID:${r.id} | ${r.slug}`));
  }
  console.log();
}

main().catch((e) => {
  console.error("Fatal error:", e.message);
  process.exit(1);
});
