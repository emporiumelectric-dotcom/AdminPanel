// Run: node tests/bulk-import.test.cjs   (no dependencies)
const assert = require("assert");
const B = require("../bulk-import.js");
let n = 0;
function t(name, fn) { fn(); n++; console.log("ok -", name); }

const sheet = [
  "Item Name\tCompany\tGroup\tQty\tRate",
  "HAV.FAN -1200MM ENTICER PEARL WHITE GOLD\tHAVELLS\tHAVELLS FAN\t3\t2450",
  "408696 DX3 MCB FP C 16A\tLEGRAND\tLEGRAND DX3\t1\t900",
  "INDO MODULAR BOX 4M\tINDOASIAN\tBOX\t0\t40",
  "ETERNO 6WAY PLATE\tLEGRAND\tPLATE\t5\t120",
].join("\n");

t("reads a tab sheet with header", () => {
  const { rows, header } = B.buildRows(sheet, []);
  assert.ok(header);
  assert.strictEqual(rows.length, 4);
});

t("never uses Rate as the price", () => {
  const { rows } = B.buildRows(sheet, []);
  rows.forEach(r => assert.strictEqual(r.price, ""));
});

t("cleans names, brands and categories", () => {
  const { rows } = B.buildRows(sheet, []);
  assert.strictEqual(rows[0].brand, "Havells");
  assert.strictEqual(rows[0].category, "Fans");
  assert.match(rows[0].name, /1200mm/);
  assert.strictEqual(rows[1].category, "Circuit Protection");
  assert.match(rows[1].spec, /Catalogue no\. 408696/);
  assert.ok(!/408696/.test(rows[1].name));
  assert.match(rows[2].name, /4M\b/);
  assert.strictEqual(rows[2].inStock, false);
  assert.match(rows[3].name, /6 Way/);
});

t("marks products already on the site and repeats", () => {
  const first = B.buildRows(sheet, []).rows[0];
  const existing = [{ id: 7, Name: first.name, Brand: first.brand }];
  const { rows } = B.buildRows(sheet + "\nHAV.FAN -1200MM ENTICER PEARL WHITE GOLD\tHAVELLS\tHAVELLS FAN\t1", existing);
  assert.strictEqual(rows[0].status, "listed");
  assert.strictEqual(rows[0].existingId, 7);
  assert.strictEqual(rows[0].selected, false);
  assert.strictEqual(rows[4].status, "listed"); // a repeat of a listed product still reads as listed
  const again = B.buildRows(sheet + "\n408696 DX3 MCB FP C 16A\tLEGRAND\tLEGRAND DX3\t1", existing).rows;
  assert.strictEqual(again[4].status, "repeat");
  assert.strictEqual(again[4].selected, false);
  assert.strictEqual(rows[1].status, "new");
  assert.strictEqual(rows[1].selected, true);
});

t("loose match gives 'maybe'", () => {
  const existing = [{ id: 3, Name: "Ventilair DX HS 200mm", Brand: "Havells" }];
  const { rows } = B.buildRows("HAVELLS FAN 200MM VENTILAIR DX HS", existing);
  assert.strictEqual(rows[0].status, "maybe");
});

t("one name per line works with no header", () => {
  const { rows, header } = B.buildRows("POLYCAB WIRE 1.5 SQ MM 90M\nV-GUARD GEYSER 15L", []);
  assert.ok(!header);
  assert.strictEqual(rows[0].brand, "Polycab");
  assert.strictEqual(rows[0].category, "Wires and Cables");
  assert.strictEqual(rows[1].brand, "V-Guard");
  assert.strictEqual(rows[1].category, "Geysers");
});

t("merge as variants", () => {
  const { rows } = B.buildRows("HAVELLS FAN 1200MM ENTICER WHITE\nHAVELLS FAN 1200MM ENTICER BROWN", []);
  const m = B.mergeAsVariants(rows, "colour");
  assert.match(m.name, /Enticer$/);
  assert.strictEqual(m.variants.length, 2);
  assert.deepStrictEqual(m.variants.map(v => v.variant_type), ["colour", "colour"]);
});

t("every category guess is a website category", () => {
  const { rows } = B.buildRows(sheet, []);
  rows.forEach(r => assert.ok(B.CATEGORIES.includes(r.category), r.category));
});

t("fan shorthand from the real stock list", () => {
  const { rows } = B.buildRows([
    "3698502 INDO . 250M EXHUST FAN",
    "HAV. 1200FAN FUSION PRIME PL IV GOLD",
    "HAV. 1200MM FAN INVENO LX BLDC STAIN WH",
    "USHA FAN. KIDS BARBIE CAREERS",
    "HAV. (STANDARD) 1200MM FAN RIPPLE BRONZE SMOKE BRN",
  ].join("\n"), []);
  assert.strictEqual(rows[0].name, "250mm Exhaust Fan");
  assert.strictEqual(rows[1].name, "1200mm Fan Fusion Prime PL IV Gold");
  assert.strictEqual(rows[2].name, "1200mm Fan Inveno LX BLDC Satin White");
  assert.strictEqual(rows[3].name, "Fan Kids Barbie Careers");
  assert.strictEqual(rows[4].name, "Standard 1200mm Fan Ripple Bronze Smoke Brown");
});

t("site titles with extra words still flag as similar", () => {
  const existing = [
    { id: 154, Name: "Havells Nicola 1200mm High Performance at Low Voltage (HPLV) Ceiling Fan (Gold Mist Copper)", Brand: "Havells" },
    { id: 149, Name: "Havells Inveno LX 1200 mm BLDC Ceiling Fan Satin Mist", Brand: "Havells" },
  ];
  const { rows } = B.buildRows("HAV.FAN -1200MM NICOLA GOLD MIST COPPER\nHAV. 1200MM FAN INVENO LX BLDC STAIN MIST\nHAV.FAN -1200MM NICOLA BRONZE COPPER", existing);
  assert.deepStrictEqual(rows.map(r => r.status), ["maybe", "maybe", "new"]);
  assert.strictEqual(rows[0].existingId, 154);
});

console.log(n + " tests passed");
