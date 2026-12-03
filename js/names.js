// Helpers for the list of people involved in a steal.
//  * New moves store `thieves: ["Maria G.", "Jun Park"]` (one entry per person).
//  * Older moves only have the free-text `thief` field ("Maria G. & Jun Park");
//    thievesOf() splits those on commas, "&", "and", "+", "/" or ";".
//  * `thief` keeps being written (as a joined string) so older copies of the app still work.

export const cleanName = (s) => String(s ?? "").trim().replace(/\s+/g, " ").slice(0, 60);
export const normKey = (s) => cleanName(s).toLowerCase();

export function dedupe(names) {
  const seen = new Set();
  return names.map(cleanName).filter((n) => {
    const k = n.toLowerCase();
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function splitNames(text) {
  if (!text) return [];
  return dedupe(String(text).split(/\s*(?:,|&|\+|\/|;|\band\b)\s*/i));
}

export const hasTags = (m) => Array.isArray(m.thieves) && m.thieves.length > 0;
export const thievesOf = (m) => (hasTags(m) ? dedupe(m.thieves) : splitNames(m.thief));

// "Maria G." · "Maria G. & Jun Park" · "Ann, Bo & Cy"
export function fmtNames(names) {
  if (!names.length) return "";
  if (names.length === 1) return names[0];
  return names.slice(0, -1).join(", ") + " & " + names[names.length - 1];
}

// Everyone who has been named in a move, most-used first: [{ name, count }]
export function nameIndex(moves) {
  const map = new Map();
  for (const m of moves) {
    for (const n of thievesOf(m)) {
      const k = normKey(n);
      const e = map.get(k) || { name: n, count: 0 };
      e.count++;
      map.set(k, e);
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}
