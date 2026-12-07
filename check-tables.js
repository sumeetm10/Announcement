// Regression suite for the announcement table/header reconstruction.
//
//   node check-tables.js
//
// Runs every fixture in table-fixtures/ through the REAL pipeline
// (fetch-announcements.js --classify-test, no network, no Gemini key) and
// compares the <table> / <thead> counts (and, where a fixture states it, the
// <tr> count) against table-fixtures/expected.json. Exit code 1 on any mismatch.
//
// Run this after ANY change to classifyLine, isTableHeaderRowLine,
// isBridgeLabel, headerCells, detectFinancialTables, the cell regex
// (TABLE_CELL_RE / findRowCells / splitSerial) or structuralRow /
// fitStructuralRow. The header heuristics
// are mutually load-bearing: loosening a weak marker to rescue one notice has
// twice turned ordinary prose into a table header, and tightening a section
// band has twice shattered a balance sheet into one table per section. The
// adversarial fixtures (prose, adv, adv2) exist to catch the first failure mode
// and caps exists to catch the second - a change that "fixes" a real notice
// while breaking those is not a fix.
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const DIR = path.join(__dirname, "table-fixtures");
const SCRAPER = path.join(__dirname, "fetch-announcements.js");
const expected = JSON.parse(fs.readFileSync(path.join(DIR, "expected.json"), "utf8"));

let fail = 0;
let pass = 0;
for (const name of Object.keys(expected)) {
  if (name.startsWith("_")) continue;
  // <name>.txt  = OCR text, run through the posting path (--classify-test)
  // <name>.html = a PUBLISHED body, run through retableStoredHtml - the function
  //               retable-posts.js applies to live posts (--retable-test)
  const txt = path.join(DIR, `${name}.txt`);
  const stored = path.join(DIR, `${name}.html`);
  const file = fs.existsSync(txt) ? txt : stored;
  if (!fs.existsSync(file)) {
    console.log(`MISSING  ${name}.txt / ${name}.html`);
    fail++;
    continue;
  }
  const flag = file === txt ? "--classify-test" : "--retable-test";
  let out = "";
  try {
    out = execFileSync("node", [SCRAPER, `${flag}=${file}`], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (e) {
    console.log(`CRASH    ${name}: ${(e.message || "").split("\n")[0]}`);
    fail++;
    continue;
  }
  const html = out.slice(out.indexOf("--- HTML ---"));
  const tables = (html.match(/<table>/g) || []).length;
  const thead = (html.match(/<thead>/g) || []).length;
  // Every <tr>, the <thead> one included. Optional per fixture: a table that is
  // CUT SHORT still counts as one <table> with one <thead>, so the two counts
  // above cannot see rows left outside it as paragraphs. `rows` can.
  const rows = (html.match(/<tr>/g) || []).length;
  const want = expected[name];
  const rowsOk = want.rows === undefined || rows === want.rows;
  if (tables === want.tables && thead === want.thead && rowsOk) {
    pass++;
  } else {
    fail++;
    console.log(
      `FAIL     ${name}: got tables=${tables} thead=${thead} rows=${rows}, ` +
        `want tables=${want.tables} thead=${want.thead}` +
        (want.rows === undefined ? "" : ` rows=${want.rows}`) +
        `  (${want.note})`
    );
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
