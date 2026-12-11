// Checks for what decides the tab bar's order: which tabs are pinned and where they
// sit. `node mods/ac-tabs/_tests/check.cjs`.
// pins.js imports nothing from Herdr, but it is an ES module: node --check only parses
// ES syntax in .mjs, so its text is read and its exports picked apart the plain way.
const fs = require("fs");
const path = require("path");
const assert = require("assert");

const source = fs.readFileSync(path.join(__dirname, "..", "pins.js"), "utf8")
  .replace(/^export /gm, "");

// localStorage is the one host API pins.js touches. A Map keeps it honest between calls.
const store = new Map();
const localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
};
const { pinsOf, writePins, readPins, barOrder, PIN_KEY } = new Function(
  "localStorage", `${source}\nreturn { pinsOf, writePins, readPins, barOrder, PIN_KEY };`,
)(localStorage);

const tabs = (...ids) => ids.map((id, i) => ({ id, name: String(i + 1), active: false }));

(async () => {
  // Nothing written reads as no pins at all, bad JSON too: a broken store must not throw
  // in the middle of render.
  assert.deepStrictEqual(pinsOf("s1"), [], "a space with nothing stored has no pins");
  store.set(PIN_KEY, "{not json");
  assert.deepStrictEqual(readPins(), {}, "bad JSON reads as empty");
  assert.deepStrictEqual(pinsOf("s1"), []);
  // A list that isn't a list of ids is dropped rather than trusted: an old value of the
  // wrong shape must not make the bar try to pin half a tab.
  store.set(PIN_KEY, JSON.stringify({ s1: ["a", 3, null, "b"] }));
  assert.deepStrictEqual(pinsOf("s1"), ["a", "b"], "only string ids are pins");

  // Pins are per space.
  store.clear();
  writePins("s1", ["t2"]);
  assert.deepStrictEqual(pinsOf("s1"), ["t2"]);
  assert.deepStrictEqual(pinsOf("s2"), [], "another space keeps its own pins");

  // Writing the last pin away leaves no key behind.
  writePins("s1", []);
  assert.deepStrictEqual(readPins(), {}, "no empty bucket is kept");

  // Order: pinned first, in the order they were pinned, then everything else in Herdr's
  // order, untouched.
  const list = tabs("t1", "t2", "t3", "t4", "t5");
  assert.deepStrictEqual(
    barOrder(list, ["t4", "t1"]).map((c) => c.id),
    ["t4", "t1", "t2", "t3", "t5"],
    "pinned tabs lead, in pin order; the rest keep their places",
  );
  assert.deepStrictEqual(
    barOrder(list, []).map((c) => c.id),
    ["t1", "t2", "t3", "t4", "t5"],
    "no pins is Herdr's own order",
  );
  assert.deepStrictEqual(
    barOrder(list, ["t4"]).map((c) => c.id),
    ["t4", "t1", "t2", "t3", "t5"],
    "one pin leads alone",
  );
  assert.deepStrictEqual(
    barOrder(list, list.map((c) => c.id).reverse()).map((c) => c.id),
    ["t5", "t4", "t3", "t2", "t1"],
    "every tab pinned is pin order, start to end",
  );

  // A pin of a tab that is gone (closed elsewhere) changes nothing: the barorder only ranks
  // ids it has. A stale id must not push a live tab around.
  assert.deepStrictEqual(
    barOrder(tabs("t1", "t2"), ["gone"]).map((c) => c.id),
    ["t1", "t2"],
    "a pin of a gone tab leaves the rest in place",
  );
  assert.deepStrictEqual(
    barOrder(tabs("t1", "t2"), ["gone", "t2"]).map((c) => c.id),
    ["t2", "t1"],
    "a live pin after a gone one still leads",
  );

  // An empty bar and one tab: no crash, no reordering.
  assert.deepStrictEqual(barOrder([], ["t1"]), []);
  assert.deepStrictEqual(barOrder(tabs("t1"), []).map((c) => c.id), ["t1"]);

  store.clear();
  console.log("ac-tabs: all checks passed");
})();
