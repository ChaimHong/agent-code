// Pinned tabs, per space: a space's pinned tabs sit first on the bar, in the
// order they were pinned (VS Code's). A space is the bucket, so a pin made in
// one space says nothing about another. Kept in the tab's own view rather than
// shared, so the bar reads it in the same frame it changes.
export const PIN_KEY = "ac-tabs.pins";

export function readPins() {
  try {
    const v = JSON.parse(localStorage.getItem(PIN_KEY) ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}

export function pinsOf(space) {
  const list = readPins()[space] ?? [];
  return Array.isArray(list) ? list.filter(id => typeof id === "string") : [];
}

export function writePins(space, list) {
  const all = readPins();
  if (list.length) all[space] = list;
  else delete all[space];
  localStorage.setItem(PIN_KEY, JSON.stringify(all));
}

// The tab bar's order: this space's pinned tabs first (in pin order), then the
// rest as Herdr keeps them.
export function barOrder(tabs, pins) {
  const rank = (id) => {
    const at = pins.indexOf(id);
    return at < 0 ? Infinity : at;
  };
  return tabs.map((c, i) => ({ c, i, r: rank(c.id) }))
    .sort((a, b) => (a.r === b.r ? a.i - b.i : a.r - b.r))
    .map(x => x.c);
}

