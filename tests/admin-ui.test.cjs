// Runs the real admin page in jsdom with every Supabase call faked, so nothing
// reaches the live database. Checks Bulk Add and the product list in both modes:
// the function that is live today (no drafts) and v3 (hidden drafts).
// Run: npm i --no-save jsdom && node tests/admin-ui.test.cjs
const { JSDOM } = require("jsdom");
const fs = require("fs");
const path = require("path");
const assert = require("assert");

const ROOT = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8")
  .replace('<script src="bulk-import.js"></script>', () => "<script>" + fs.readFileSync(path.join(ROOT, "bulk-import.js"), "utf8") + "</script>")
  .replace(/<link[^>]+fonts\.googleapis[^>]+>/, "");

const LIST = [
  "Item Name\tCompany\tGroup\tQty\tRate",
  "HAV.FAN -1200MM ENTICER PEARL WHITE GOLD\tHAVELLS\tHAVELLS FAN\t3\t2450",
  "408696 DX3 MCB FP C 16A\tLEGRAND\tLEGRAND DX3\t1\t900",
  "INDO MODULAR BOX 4M\tINDOASIAN\tBOX\t0\t40",
  "FAILME TEST ITEM\tHAVELLS\tHAVELLS FAN\t1\t1",
  "HAVELLS FAN 1200MM STEALTH WHITE\tHAVELLS\tHAVELLS FAN\t1\t1",
  "HAVELLS FAN 1200MM STEALTH BROWN\tHAVELLS\tHAVELLS FAN\t0\t1",
].join("\n");

function fakeBackend(drafts) {
  const db = {
    products: [
      { id: 3, Name: "Ventilair DX HS 200mm", Brand: "Havells", Category: "Fans", Spec: "", Price: "₹1,850", Photo_url: "https://x/p.jpg", in_stock: true, is_published: true },
      { id: 2, Name: "Fan 1200mm Enticer Pearl White Gold", Brand: "Havells", Category: "Fans", Spec: "", Price: "", Photo_url: "", in_stock: true, is_published: true },
      { id: 1, Name: "<b>Arteor</b> Plate 8M", Brand: "Legrand", Category: "Switches", Spec: "", Price: "", Photo_url: "", in_stock: false, is_published: true },
    ],
    variants: [], calls: [], nextId: 100, other: [],
  };
  const reply = (status, body) => Promise.resolve({ ok: status < 300, status, json: async () => JSON.parse(JSON.stringify(body)) });
  async function fetch(url, opts = {}) {
    url = String(url);
    if (url.includes("/functions/v1/admin-products")) {
      const body = JSON.parse(opts.body || "{}"); db.calls.push(body);
      switch (body.action) {
        case "listProducts": return drafts ? reply(200, { products: db.products.slice().sort((a, b) => b.id - a.id) }) : reply(400, { error: "Unknown action: listProducts" });
        case "insertProduct": {
          if (/failme/i.test(body.product.Name)) return reply(500, { error: "boom" });
          const p = Object.assign({ id: db.nextId++, is_published: true }, body.product); db.products.push(p); return reply(200, { product: p });
        }
        case "replaceVariants": db.variants.push(...body.variants.map(v => Object.assign({ product_id: body.product_id }, v))); return reply(200, { variants: body.variants });
        case "setPublished": db.products.forEach(p => { if (body.ids.includes(p.id)) p.is_published = body.published; }); return reply(200, { updated: body.ids.length });
        default: return reply(200, {});
      }
    }
    if (url.includes("/rest/v1/products")) return reply(200, db.products.filter(p => p.is_published !== false).sort((a, b) => b.id - a.id));
    if (url.includes("/rest/v1/")) return reply(200, []);
    if (!url.includes("localhost:7842")) db.other.push(url); // scrape-server health ping is expected to fail
    throw new TypeError("network blocked in test");
  }
  return { db, fetch };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, what) {
  for (let i = 0; i < 300; i++) { if (fn()) return; await sleep(10); }
  throw new Error("timed out waiting for " + what);
}

async function run(drafts) {
  const tag = drafts ? "drafts" : "live-today";
  const back = fakeBackend(drafts);
  const errors = [];
  const dom = new JSDOM(html, {
    runScripts: "dangerously", url: "https://admin.example.test/",
    beforeParse(w) {
      w.fetch = back.fetch;
      w.sessionStorage.setItem("ee_admin_token", "test-token");
      w.confirm = () => true;
      w.alert = m => errors.push("alert: " + m);
      w.prompt = (m, d) => /What differs/.test(m) ? "colour" : d;
      w.addEventListener("error", e => errors.push(e.message));
    },
  });
  const w = dom.window, d = w.document;
  const $ = s => d.querySelector(s), $$ = s => [...d.querySelectorAll(s)];
  const change = (el, v) => {
    if (v !== undefined) { if (el.type === "checkbox") el.checked = v; else el.value = v; }
    el.dispatchEvent(new w.Event(el.tagName === "SELECT" || el.type === "checkbox" ? "change" : "input", { bubbles: true }));
  };
  const chip = re => $$("#list-chips .chip").find(c => re.test(c.textContent));

  await until(() => $("#s-total").textContent !== "-", "stats");
  assert.strictEqual($("#s-total").textContent, "3", tag + " live count");
  assert.strictEqual($("#s-nophoto").textContent, "2", tag + " need photo");
  assert.strictEqual($("#bulk-pub-btn").style.display !== "none", drafts, tag + " publish button only with drafts");

  // All Products
  w.switchTab("list");
  await until(() => $(".products-table"), "list");
  assert.ok($(".products-table").textContent.includes("<b>Arteor</b> Plate 8M"), tag + " names are escaped, not run as HTML");
  chip(/Need photo/).click();
  assert.strictEqual($$(".products-table tbody tr").length, 2, tag + " need-photo filter");
  chip(/^All/).click();

  // Single add: "Save & Add Next" keeps brand and category for the next product
  $("#f-name").value = "Fan 1200mm Stealth Air Gold";
  $("#f-brand").value = "havells";
  w.setCategoryValue("f-cat", "f-cat-other", "Fans");
  $("#save-next-btn").click();
  await until(() => back.db.calls.some(c => c.action === "replaceVariants"), "single save");
  const single = back.db.calls.find(c => c.action === "insertProduct");
  assert.strictEqual(single.product.Brand, "Havells", tag + " brand name tidied");
  assert.strictEqual(single.product.is_published, drafts ? true : undefined, tag + " single add shows on site by default");
  await until(() => $("#f-name").value === "", "form reset");
  assert.strictEqual($("#f-brand").value, "Havells", tag + " brand kept for next");
  assert.strictEqual(w.getCategoryValue("f-cat", "f-cat-other"), "Fans", tag + " category kept for next");
  back.db.calls.length = 0;
  await until(() => $$(".products-table tbody tr").length === 4, "list refresh");

  // Bulk Add
  w.switchTab("bulk");
  assert.ok(drafts ? /hidden drafts/.test($("#bulk-mode-note").textContent) : /straight away/.test($("#bulk-mode-note").textContent), tag + " mode note");
  $("#bulk-paste").value = LIST;
  $("#bulk-read-btn").click();
  await until(() => $$("#bulk-grid tbody tr").length, "grid");
  change($("#bulk-show"), "all");
  let rows = $$("#bulk-grid tbody tr");
  assert.strictEqual(rows.length, 6, tag + " rows read");
  assert.match(rows[0].querySelector("[data-f=name]").value, /Enticer/);
  assert.ok(rows[0].querySelector(".tag-listed"), tag + " product already on site is marked");
  assert.ok(!rows[0].querySelector("[data-f=selected]").checked, tag + " listed product not ticked");
  rows.forEach(r => assert.strictEqual(r.querySelector("[data-f=price]").value, "", "Rate column never used as price"));

  // Fix a category in the grid
  change(rows[2].querySelector("[data-f=category]"), "Switches");

  // Merge the two Stealth rows as colour variants
  change($("#bulk-show"), "selected"); $("#bulk-untick-visible").click();
  change($("#bulk-show"), "all");
  rows = $$("#bulk-grid tbody tr");
  change(rows[4].querySelector("[data-f=selected]"), true);
  change(rows[5].querySelector("[data-f=selected]"), true);
  $("#bulk-merge-btn").click();
  assert.match($("#bulk-grid").textContent, /2 variants/, tag + " merged");

  change($("#bulk-show"), "new"); $("#bulk-tick-visible").click();
  assert.match($("#bulk-add-btn").textContent, drafts ? /Add 4 as hidden drafts/ : /Add 4 to website/, tag + " add button");
  $("#bulk-add-btn").click();
  await until(() => / added/.test($("#bulk-progress-text").textContent), "bulk add");
  const progress = $("#bulk-progress-text").textContent;
  assert.match(progress, /3 added.*1 failed/, tag + " progress: " + progress);
  const inserts = back.db.calls.filter(c => c.action === "insertProduct");
  assert.strictEqual(inserts.length, 4);
  inserts.forEach(c => assert.strictEqual(c.product.is_published, drafts ? false : undefined, tag + " draft flag"));
  assert.ok(inserts.some(c => c.product.Category === "Switches" && /Box 4M/.test(c.product.Name)), tag + " grid edit was saved");
  assert.strictEqual(back.db.variants.length, 2, tag + " variants saved");
  assert.strictEqual($("#bulk-show").value, "failed", tag + " failed rows shown for retry");

  if (drafts) {
    await until(() => $("#s-drafts").textContent === "3", "drafts count");
    assert.strictEqual($("#s-total").textContent, "4", "drafts don't count as on website");
    w.switchTab("list");
    chip(/Hidden drafts/).click();
    assert.strictEqual($$(".products-table tbody tr").length, 3, "drafts listed");
    $("#edit-mode-btn").click();
    change($("#select-all-chk"), true);
    $("#bulk-pub-btn").click();
    await until(() => $("#s-drafts").textContent === "0", "publish");
    assert.strictEqual($("#s-total").textContent, "7", "published");
  }
  assert.deepStrictEqual(back.db.other, [], tag + " no other network calls");
  assert.deepStrictEqual(errors, [], tag + " page errors");
  w.close();
  console.log("ok -", tag);
}

(async () => { await run(false); await run(true); console.log("all page checks passed"); })()
  .catch(e => { console.error(e); process.exit(1); });
