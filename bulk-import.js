/* Bulk import helpers for the Product Manager.
 *
 * Pure functions only (no DOM, no network) so they can be unit-tested in Node
 * (see tests/bulk-import.test.cjs) and reused by the page. Turns a pasted
 * Excel / Tally / ShopManager stock list into clean website product rows:
 *   - reads TSV (copied Excel cells), CSV (quoted) or a plain list of names
 *   - maps headers like "Item Name", "Company", "Group", "MRP", "Qty"
 *   - cleans Tally-style names ("HAV. MCB 10A SP" -> brand Havells, "MCB 10A SP")
 *   - guesses the website category the storefront actually understands
 *   - flags rows already on the website or repeated in the same paste
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.EEBulk = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // Category names the website maps (catalogue.js aliases / generate_product_pages.py).
  // Anything outside this list is shown under "Appliances" on the site.
  var CATEGORIES = ["Fans", "Lights and LEDs", "Outdoor Lighting", "Switches", "Circuit Protection",
    "Wires and Cables", "ACs and Freezers", "Geysers", "Appliances"];

  // Canonical brand -> prefixes/spellings seen in Tally and ShopManager item names.
  var BRANDS = [
    ["Havells", ["HAVELLS", "HAVELL", "HAV"]],
    ["Legrand", ["LEGRAND", "LEG"]],
    ["KEI", ["KEI"]],
    ["Vmarc", ["VMARC", "V-MARC", "V MARC"]],
    ["Indoasian", ["INDOASIAN", "INDO ASIAN", "INDO"]],
    ["V-Guard", ["V-GUARD", "V GUARD", "VGUARD", "VG"]],
    ["Atomberg", ["ATOMBERG", "ATOM"]],
    ["Lloyd", ["LLOYD"]],
    ["Nortek", ["NORTEK"]],
    ["Surya", ["SURYA"]],
    ["Polycab", ["POLYCAB"]],
    ["Orient", ["ORIENT"]],
    ["Bajaj", ["BAJAJ"]],
    ["Usha", ["USHA"]],
    ["Crompton", ["CROMPTON"]],
    ["Anchor", ["ANCHOR"]],
    ["Cello", ["CELLO"]],
    ["Philips", ["PHILIPS"]],
    ["Syska", ["SYSKA"]],
    ["Wipro", ["WIPRO"]],
    ["Goldmedal", ["GOLDMEDAL", "GOLD MEDAL"]],
    ["Pressfit", ["PRESSFIT"]],
    ["Benlo", ["BENLO"]],
    ["Butterfly", ["BUTTERFLY"]],
    ["Sujata", ["SUJATA"]],
    ["Daikin", ["DAIKIN"]],
    ["Mitsubishi", ["MITSUBISHI"]],
    ["Blue Star", ["BLUE STAR", "BLUESTAR"]],
    ["Samsung", ["SAMSUNG"]],
    ["Celfrost", ["CELFROST"]],
    ["Shreenath", ["SHREENATH", "SHRINATH"]],
    ["Juvas", ["JUVAS"]]
  ];
  // Misspellings / short forms seen in stock names, checked as prefixes only.
  var BRAND_TYPOS = [["Havells", ["HAVELS", "HAVEL"]], ["Polycab", ["POLY"]], ["V-Guard", ["V-GURRD", "V-GAURD", "VGAURD"]]];
  var BRAND_NAMES = BRANDS.map(function (b) { return b[0]; });

  // Short codes that stay upper case in a cleaned name.
  var ACRONYMS = ["MCB", "RCCB", "RCBO", "ELCB", "MCCB", "DB", "SPN", "TPN", "DP", "SP", "TP", "FP", "TPN",
    "LED", "COB", "USB", "BLDC", "IOT", "AC", "DC", "HD", "TV", "RJ", "ISI", "FRLS", "HFFR", "FR", "PVC",
    "CFL", "UV", "RO", "IR", "SS", "MS", "GI", "HRFR", "LS", "ZH", "XLPE", "UPVC", "DD", "ISO", "AL", "CU",
    "TT", "NXT", "OTG", "WIFI", "BEE", "ABS", "PC", "GLS", "LAN", "CCTV", "POE", "HDMI"];

  function clean(s) { return String(s == null ? "" : s).replace(/\s+/g, " ").trim(); }
  function norm(s) { return clean(s).toLowerCase().replace(/[^a-z0-9]/g, ""); }

  /* ---------- parsing ---------- */

  function parseDelimited(text, delim) {
    // RFC 4180-ish: quoted fields may contain the delimiter, quotes ("") and newlines.
    var rows = [], row = [], field = "", inQ = false, i, c;
    for (i = 0; i < text.length; i++) {
      c = text[i];
      if (inQ) {
        if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
        else field += c;
      } else if (c === '"' && field === "") inQ = true;
      else if (c === delim) { row.push(field); field = ""; }
      else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
      else if (c !== "\r") field += c;
    }
    if (field !== "" || row.length) { row.push(field); rows.push(row); }
    return rows.filter(function (r) { return r.some(function (f) { return clean(f) !== ""; }); });
  }

  function detectDelimiter(text) {
    var first = text.split(/\r?\n/).slice(0, 5).join("\n");
    if (first.indexOf("\t") !== -1) return "\t";
    if (first.indexOf(",") !== -1 && /,/.test(text.split(/\r?\n/)[0] || "")) return ",";
    if (first.indexOf(";") !== -1) return ";";
    return null; // one name per line
  }

  var HEADER_MAP = {
    name: /^(item ?name|name of item|product ?name|product|item|name|particulars|stock ?item|description of goods|model)$/,
    brand: /^(brand|company|make|manufacturer|brand ?name)$/,
    category: /^(category|group|stock ?group|item ?group|type|sub ?category)$/,
    price: /^(price|mrp|selling ?price|sale ?price|website ?price|retail ?price|rs|₹)$/,
    spec: /^(spec|specs|specification|specifications|details|description|features|note)$/,
    qty: /^(qty|quantity|closing ?qty|closing ?stock|closing ?balance|stock|stock ?qty|in ?stock|available)$/
  };

  function mapHeader(cells) {
    var map = {}, hits = 0;
    cells.forEach(function (cell, idx) {
      var h = clean(cell).toLowerCase().replace(/[.:*_]/g, " ").replace(/\s+/g, " ").trim();
      Object.keys(HEADER_MAP).forEach(function (key) {
        if (map[key] === undefined && HEADER_MAP[key].test(h)) { map[key] = idx; hits++; }
      });
    });
    return hits && map.name !== undefined ? map : null;
  }

  // Returns [{name, brand, category, price, spec, inStock, source}] (raw, uncleaned values).
  function parseInput(text) {
    text = String(text || "").replace(/^﻿/, "");
    if (!clean(text)) return { rows: [], header: null };
    var delim = detectDelimiter(text);
    var table = delim ? parseDelimited(text, delim) : text.split(/\r?\n/).map(function (l) { return [l]; })
      .filter(function (r) { return clean(r[0]); });
    var header = mapHeader(table[0] || []);
    var body = header ? table.slice(1) : table;
    var map = header || { name: 0 };
    var rows = body.map(function (cells) {
      function get(k) { return map[k] === undefined ? "" : clean(cells[map[k]]); }
      var qtyRaw = get("qty"), inStock = true;
      if (map.qty !== undefined) {
        var q = qtyRaw.toLowerCase();
        if (/^(yes|y|true|in stock|available)$/.test(q)) inStock = true;
        else if (/^(no|n|false|out|out of stock|na)$/.test(q)) inStock = false;
        else { var n = parseFloat(q.replace(/[^0-9.\-]/g, "")); inStock = !isNaN(n) && n > 0; }
      }
      return { name: get("name"), brand: get("brand"), category: get("category"), price: get("price"),
        spec: get("spec"), inStock: inStock, source: clean(cells.join(" | ")) };
    }).filter(function (r) { return r.name; });
    return { rows: rows, header: header };
  }

  /* ---------- cleaning ---------- */

  function canonicalBrand(raw) {
    var r = clean(raw).toUpperCase();
    if (!r) return "";
    for (var i = 0; i < BRANDS.length; i++) {
      if (BRANDS[i][1].indexOf(r) !== -1 || BRANDS[i][0].toUpperCase() === r) return BRANDS[i][0];
    }
    return titleWord(clean(raw));
  }

  // Finds a brand prefix at the start of a Tally name. Returns {brand, rest}.
  function splitBrandPrefix(name) {
    var up = name.toUpperCase();
    var all = BRANDS.concat(BRAND_TYPOS);
    for (var i = 0; i < all.length; i++) {
      var prefixes = all[i][1].slice().sort(function (a, b) { return b.length - a.length; });
      for (var j = 0; j < prefixes.length; j++) {
        var p = prefixes[j];
        if (up.indexOf(p) === 0) {
          var next = up.charAt(p.length);
          // Must end at a word boundary: "HAV.", "HAV -", "HAV " but not "HAVANA".
          if (next === "" || /[\s.\-:\/,]/.test(next)) {
            return { brand: all[i][0], rest: name.slice(p.length).replace(/^[\s.\-:\/,]+/, "") };
          }
        }
      }
    }
    // Brand as a whole word later in the name ("MT800174 INDOASIAN MODULAR BOX 4M").
    for (var k = 0; k < BRANDS.length; k++) {
      var full = BRANDS[k][1][0];
      if (full.length < 4) continue;
      var re = new RegExp("(^|\\s)" + full.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?=\\s|$)", "i");
      if (re.test(name)) return { brand: BRANDS[k][0], rest: name.replace(re, " ").replace(/\s+/g, " ").trim() };
    }
    return { brand: "", rest: name };
  }

  // Leading catalogue / article numbers ("408696 DX3 MCB", "MT800174 ...", "573449 -ARTEOR").
  function splitCode(name) {
    var m = clean(name).match(/^([A-Z]{0,3}\d{5,9})\s*[-–]?\s*(.+)$/i);
    return m ? { code: m[1].toUpperCase(), rest: m[2] } : { code: "", rest: clean(name) };
  }

  // Common stock-list shorthand and misspellings, fixed word by word.
  var TYPOS = { SWTCH: "Switch", SWITH: "Switch", BLUB: "Bulb", "ALU.": "Aluminium", ALU: "Aluminium",
    WH: "White", WHT: "White", BK: "Black", BLK: "Black", BRN: "Brown", STAIN: "Satin", EXHUST: "Exhaust",
    STELTH: "Stealth", FESTVA: "Festiva", DECORE: "Decor", VANTIL: "Ventil" };

  function titleWord(w) { return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase(); }

  function formatToken(tok) {
    if (!tok) return tok;
    if (/^\(.*\)$/.test(tok)) tok = tok.slice(1, -1);         // "(STANDARD)" -> "STANDARD"
    if (/^[A-Z]{3,}\.$/i.test(tok)) tok = tok.slice(0, -1);     // "FAN." -> "FAN"
    var up = tok.toUpperCase();
    if (TYPOS[up]) return TYPOS[up];
    if (/^\d+\.\d+$/.test(tok)) return tok.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
    if (/^[A-Z]{1,2}$/i.test(tok)) return up; // RD, SQ, CW, NW, DP, SP, FP, PK ...
    // Units after a number: 1200MM, 1.50MM, 6SQMM, 10A, 100W, 90M, 15L, 25LTR, 3KW, 240V
    var m = up.match(/^(\d+(?:\.\d+)?)(SQ\.?MM|MM|CM|KW|W|A|M|V|L|LTR|LTRS|KG|MTR|MTRS|STAR)$/);
    if (m) {
      var num = m[1].replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1");
      var unit = { "SQMM": " sq mm", "SQ.MM": " sq mm", MM: "mm", CM: "cm", KW: "kW", W: "W", A: "A", M: "m",
        V: "V", L: "L", LTR: "L", LTRS: "L", KG: "kg", MTR: "m", MTRS: "m", STAR: " Star" }[m[2]];
      return num + unit;
    }
    if (/^(SQ\.?MM)$/.test(up)) return "sq mm";
    if (/^(MTR|MTRS)$/.test(up)) return "m";
    if (/^(LTR|LTRS)$/.test(up)) return "L";
    if (ACRONYMS.indexOf(up.replace(/[^A-Z]/g, "")) !== -1 && /^[A-Z]+$/.test(up.replace(/[^A-Z]/g, "")) &&
        up.replace(/[^A-Z]/g, "").length === up.replace(/[^A-Z0-9]/g, "").length) return up;
    if (/\d/.test(tok) && /[A-Z]/i.test(tok)) return up; // model codes: DX3, RJ45, 4X1
    if (/^\d/.test(tok)) return tok;
    return tok.split("-").map(titleWord).join("-");
  }

  function decodeEntities(s) {
    return s.replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  }

  function cleanName(rest) {
    var s = decodeEntities(clean(rest))
      .replace(/SQ\.?\s*MM/gi, "SQMM")
      .replace(/(\d)\.(?=[A-Z])/gi, "$1")         // "10.SQMM" -> "10SQMM", "10.MM" -> "10MM"
      .replace(/(\d)\s+(MM|SQMM|W|A|L|LTR|KW|V)\b/gi, "$1$2") // "1200 MM" -> "1200MM"
      .replace(/(SQMM)(X)/gi, "$1 $2")
      .replace(/\s*[-–]\s*(?=\d)/g, " ")        // "FAN -1200MM" -> "FAN 1200MM"
      .replace(/(\d)\s*X\s*(\d)/gi, "$1x$2")     // 4 X 1 -> 4x1
      .replace(/\s+-\s+/g, " - ")
      .replace(/^[\s\-.:]+|[\s\-.:]+$/g, "");
    // Split glued sizes, e.g. "10MM100M" -> "10MM 100M"
    s = s.replace(/(MM|SQMM)(\d)/gi, "$1 $2");
    s = s.replace(/(\d)WAY\b/gi, "$1 WAY");
    s = s.replace(/(\d)(?:MM)?FAN\b/gi, "$1MM FAN");           // "1200FAN", "1200MMFAN" -> "1200MM FAN"
    var words = s.split(" ").filter(Boolean).map(formatToken);
    // On plates, boxes and frames "4M" means 4 modules, not 4 metres.
    if (/\b(PLATE|PLATES|BOX|BOXES|FRAME|MODULAR|MODULE)\b/i.test(s)) {
      words = words.map(function (w) { return /^\d+m$/.test(w) ? w.slice(0, -1) + "M" : w; });
    }
    // On fans a size like "250M" is millimetres (fan sweeps are 100-1400mm), never metres.
    if (/\bFANS?\b/i.test(s)) {
      words = words.map(function (w) { return /^\d{3,4}m$/.test(w) && +w.slice(0, -1) <= 1600 ? w + "m" : w; });
    }
    return words.join(" ").replace(/\s+/g, " ").trim();
  }

  /* ---------- category guess ---------- */

  var CATEGORY_RULES = [
    ["Fans", /\b(FAN|FANS|EXHAUST|BLDC CEILING)\b/],
    ["Geysers", /\b(GEYSER|GEYSERS|WATER HEATER|INSTANT HEATER|STORAGE HEATER)\b/],
    ["ACs and Freezers", /\b(AC|A\.C|AIR CONDITIONER|SPLIT|FREEZER|DEEP FREEZER|INVERTER AC)\b/],
    ["Wires and Cables", /\b(WIRE|WIRES|CABLE|CABLES|FLEX|FLEXIBLE|ARMOURED|CONDUIT|PIPE|PIPES|PRESSFIT|LIFEGUARD|LIFELINE|CASING|CLIP|CLIPS|GLAND|LUGS?)\b/],
    ["Circuit Protection", /\b(MCB|MCCB|RCCB|RCBO|ELCB|ISOLATOR|ISO|DB|DD|DX3|CHANGEOVER|CHANGE OVER|DISTRIBUTION|SPN|TPN|SURGE)\b/],
    ["Outdoor Lighting", /\b(FLOOD|FLOODLIGHT|STREET|STREETLIGHT|GARDEN|BOLLARD|OUTDOOR|GATE LIGHT|WELL GLASS|HIGH BAY|HIGHBAY)\b/],
    ["Lights and LEDs", /\b(LED|BULB|BULBS|BATTEN|TUBE|TUBELIGHT|PANEL|COB|DOWNLIGHT|DOWN LIGHT|SPOT|SPOTLIGHT|LAMP|LIGHT|LIGHTS|TORCH|LUMINAIRE|STRIP|CFL|CHANDELIER)\b/],
    ["Switches", /\b(SWITCH|SWITCHES|SOCKET|SOCKETS|PLATE|PLATES|MODULAR|MODULE|REGULATOR|DIMMER|BELL|BUZZER|INDICATOR|HOLDER|JACK|CHARGER|ALLZY|MYRIUS|ARTEOR|BRITZY|LYNCUS|MYLINC|FABIO|CORAL|OLEUM|PENTA|ROMA|PIANO|BOX|BOXES|EXTENSION|SPIKE|PLUG|TOP|ANGLE HOLDER)\b/],
    ["Appliances", /\b(IRON|MIXER|GRINDER|KETTLE|TOASTER|COOLER|HEATER|ROOM HEATER|STABILIZER|STABILISER|PURIFIER|CHIMNEY|INDUCTION|OVEN|JUICER|BLENDER|HAIR|DRYER|TRIMMER|STRAIGHTENER|VACUUM|INVERTER|BATTERY|PUMP|MOTOR|GAS STOVE|SANDWICH)\b/]
  ];

  // Returns {category, sure}. "sure" is false when we fell back to Appliances blindly.
  function guessCategory(name, rawCategory) {
    var text = (clean(rawCategory) + " " + clean(name)).toUpperCase();
    // Exact website category in the source wins.
    var exact = CATEGORIES.filter(function (c) { return c.toUpperCase() === clean(rawCategory).toUpperCase(); })[0];
    if (exact) return { category: exact, sure: true };
    // The item name is more specific than the stock group, so try it first.
    var texts = [clean(name).toUpperCase(), text];
    for (var t = 0; t < texts.length; t++) {
      for (var i = 0; i < CATEGORY_RULES.length; i++) {
        if (CATEGORY_RULES[i][1].test(texts[t])) return { category: CATEGORY_RULES[i][0], sure: true };
      }
    }
    // Litre sizes with no other clue are almost always water heaters here; still flagged for review.
    if (/\b\d+(\.\d+)?\s*(L|LTR|LTRS)\b/i.test(name) && !/FRYER|COOLER|COOKER|KETTLE|PURIFIER/i.test(name)) {
      return { category: "Geysers", sure: false };
    }
    return { category: "Appliances", sure: false };
  }

  // Loose match for "already listed": same brand and nearly the same words in any order.
  // Brand words are compared separately, so a site name that starts "Havells ..." still matches.
  var BRAND_WORDS = {};
  BRANDS.forEach(function (b) { BRAND_WORDS[b[0].toLowerCase()] = 1; });
  var GENERIC = { fan: 1, fans: 1, led: 1, light: 1, wire: 1, ceiling: 1, the: 1, with: 1, and: 1 };
  function wordSet(name) {
    var out = {};
    clean(name).toLowerCase().replace(/(\d)\s*mm\b/g, "$1mm").replace(/[^a-z0-9.\s]/g, " ").split(/\s+/).forEach(function (w) {
      w = w.replace(/\.$/, ""); if (w && !GENERIC[w] && !BRAND_WORDS[w]) out[w] = 1;
    });
    return Object.keys(out);
  }
  function similar(a, b) {
    var A = wordSet(a), B = wordSet(b);
    if (A.length < 2 || B.length < 2) return false;
    var inter = A.filter(function (w) { return B.indexOf(w) !== -1; }).length;
    // Nearly the same words, or every word of the shorter name (4+ words) inside the longer one,
    // e.g. "Fan 1200mm Nicola Gold Mist Copper" vs a site title with extra marketing words.
    return inter / (A.length + B.length - inter) >= 0.75 || (Math.min(A.length, B.length) >= 4 && inter === Math.min(A.length, B.length));
  }

  /* ---------- price ---------- */

  function cleanPrice(raw) {
    var s = clean(raw);
    if (!s) return "";
    var n = parseFloat(s.replace(/^(?:rs\.?|inr|₹)\s*/i, "").replace(/,/g, ""));
    if (isNaN(n) || n <= 0) return "";
    return String(Math.round(n));
  }

  /* ---------- whole pipeline ---------- */

  function keyOf(brand, name) { return norm(brand) + "|" + norm(name); }

  // existing: [{Name, Brand}] currently in the product table.
  function buildRows(text, existing) {
    var parsed = parseInput(text);
    var have = {};
    (existing || []).forEach(function (p) { have[keyOf(p.Brand, p.Name)] = p.id; });
    var seen = {};
    var rows = parsed.rows.map(function (r, idx) {
      var coded = splitCode(r.name);
      var split = splitBrandPrefix(coded.rest);
      var brand = canonicalBrand(r.brand) || split.brand;
      // If a brand column was given, still strip a matching prefix from the name.
      var rest = split.brand && (!r.brand || split.brand === brand) ? split.rest : coded.rest;
      var name = cleanName(rest) || cleanName(r.name);
      var spec = r.spec || (coded.code ? "Catalogue no. " + coded.code : "");
      var cat = guessCategory(r.name, r.category);
      var key = keyOf(brand, name);
      var status = "new";
      var loose = null;
      if (have[key] === undefined) {
        (existing || []).some(function (p) {
          if (norm(p.Brand) === norm(brand) && similar(p.Name, name)) { loose = p.id; return true; }
          return false;
        });
      }
      if (have[key] !== undefined) status = "listed";
      else if (loose !== null) { status = "maybe"; have[key] = loose; }
      else if (seen[key]) status = "repeat";
      seen[key] = true;
      return {
        idx: idx, name: name, brand: brand, category: cat.category, categorySure: cat.sure,
        price: cleanPrice(r.price), spec: spec, inStock: r.inStock, source: r.source,
        status: status, existingId: have[key], selected: status === "new", variants: []
      };
    });
    return { rows: rows, header: parsed.header };
  }

  // Merge several rows into one product whose variants are what differs between names.
  function mergeAsVariants(rows, variantType) {
    if (!rows.length) return null;
    var names = rows.map(function (r) { return r.name; });
    var words = names.map(function (n) { return n.split(" "); });
    var common = [];
    for (var i = 0; i < words[0].length; i++) {
      var w = words[0][i];
      if (words.every(function (ws) { return ws[i] === w; })) common.push(w); else break;
    }
    var base = common.join(" ").trim() || names[0];
    var prices = rows.map(function (r) { return r.price; }).filter(Boolean);
    return {
      name: base,
      brand: rows[0].brand,
      category: rows[0].category,
      categorySure: true,
      price: prices.length ? String(Math.min.apply(null, prices.map(Number))) : "",
      spec: rows[0].spec || "",
      inStock: rows.some(function (r) { return r.inStock; }),
      status: "new",
      selected: true,
      source: "Merged " + rows.length + " rows",
      variants: rows.map(function (r) {
        var value = r.name.split(" ").slice(common.length).join(" ").trim() || r.name;
        return { variant_type: variantType || "size", variant_value: value, price: r.price || "",
          in_stock: !!r.inStock, linked_product_id: null };
      })
    };
  }

  return {
    CATEGORIES: CATEGORIES, BRAND_NAMES: BRAND_NAMES,
    parseInput: parseInput, parseDelimited: parseDelimited, canonicalBrand: canonicalBrand,
    splitBrandPrefix: splitBrandPrefix, splitCode: splitCode, cleanName: cleanName, guessCategory: guessCategory,
    cleanPrice: cleanPrice, buildRows: buildRows, mergeAsVariants: mergeAsVariants, norm: norm, similar: similar, keyOf: keyOf
  };
});
