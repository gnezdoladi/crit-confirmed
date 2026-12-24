/**
 * Pure helpers (no Foundry globals) — parsing pasted tables and turning
 * table text into dnd5e enrichers. Kept separate so they can be unit-tested in Node.
 */

export const ABILITIES = {
  str: "str", strength: "str",
  dex: "dex", dexterity: "dex",
  con: "con", constitution: "con",
  int: "int", intelligence: "int",
  wis: "wis", wisdom: "wis",
  cha: "cha", charisma: "cha"
};

export const SKILLS = {
  "acrobatics": "acr", "animal handling": "ani", "arcana": "arc", "athletics": "ath",
  "deception": "dec", "history": "his", "insight": "ins", "intimidation": "itm",
  "investigation": "inv", "medicine": "med", "nature": "nat", "perception": "prc",
  "performance": "prf", "persuasion": "per", "religion": "rel", "sleight of hand": "slt",
  "stealth": "ste", "survival": "sur"
};

export const DAMAGE_TYPES = [
  "acid", "bludgeoning", "cold", "fire", "force", "lightning", "necrotic",
  "piercing", "poison", "psychic", "radiant", "slashing", "thunder"
];

const RANGE_RE = /^\s*(\d{1,3})(?:\s*[-–—]\s*(\d{1,3}))?\s*%?\s*$/;

/* -------------------------------------------- */
/*  Parsing pasted tables                       */
/* -------------------------------------------- */

function splitCells(line) {
  if (line.includes("\t")) return line.split("\t");
  if (line.includes("|")) {
    const cells = line.split("|");
    if (line.trim().startsWith("|")) cells.shift();
    if (line.trim().endsWith("|")) cells.pop();
    return cells;
  }
  const m = line.match(/^\s*(\d{1,3}(?:\s*[-–—]\s*\d{1,3})?)\s*%?\s*[.:)]?\s+(.+)$/);
  return m ? [m[1], m[2]] : [line];
}

const toNum = s => (s === "00" ? 100 : Number(s));

/**
 * Parse a table pasted from a web page (tab-separated, Markdown pipes,
 * or "N-M text" lines) into rows {range:[lo,hi], description, effect}.
 * Gaps between ranges are closed by stretching the previous row.
 * @returns {{rows: object[], gapsFixed: number}}
 */
export function parseTableText(raw) {
  const rows = [];
  const lines = String(raw ?? "").replace(/\r/g, "").split("\n");
  for (const line of lines) {
    if (!line.trim()) continue;
    const cells = splitCells(line).map(c => c.replace(/\*\*/g, "").replace(/\s+/g, " ").trim());
    if (cells.every(c => !c || /^:?-{2,}:?$/.test(c))) continue;     // markdown separator
    if (/^roll\b/i.test(cells[0]) && cells.length > 1) continue;       // header row
    const rm = cells[0]?.match(RANGE_RE);
    if (rm) {
      const lo = toNum(rm[1]);
      const hi = rm[2] ? toNum(rm[2]) : lo;
      rows.push({
        range: [Math.min(lo, hi), Math.max(lo, hi)],
        description: cells[1] ?? "",
        effect: cells.slice(2).filter(Boolean).join(" ")
      });
    } else if (rows.length) {
      // Continuation of a multi-line cell
      const extra = cells.filter(Boolean).join(" ");
      if (!extra || /^roll\s*%/i.test(extra)) continue;
      const last = rows[rows.length - 1];
      if (last.effect) last.effect += ` ${extra}`;
      else if (last.description) last.effect = extra;
      else last.description = extra;
    }
  }

  rows.sort((a, b) => a.range[0] - b.range[0]);
  let gapsFixed = 0;
  for (let i = 0; i < rows.length; i++) {
    const next = rows[i + 1];
    if (next && next.range[0] > rows[i].range[1] + 1) {
      rows[i].range[1] = next.range[0] - 1;
      gapsFixed++;
    }
  }
  if (rows.length) {
    if (rows[0].range[0] > 1) { rows[0].range[0] = 1; gapsFixed++; }
    const last = rows[rows.length - 1];
    if (last.range[1] < 100) { last.range[1] = 100; gapsFixed++; }
  }
  return { rows, gapsFixed };
}

/* -------------------------------------------- */
/*  Text → enrichers                            */
/* -------------------------------------------- */

export function escapeHTML(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Keep only the Melee: or Ranged: part when an entry has both. */
export function pickMeleeRanged(text, range) {
  if (!range) return text;
  const markers = [...text.matchAll(/\b(Melee|Ranged)\s*:/gi)];
  const kinds = new Set(markers.map(m => m[1].toLowerCase()));
  if (!(kinds.has("melee") && kinds.has("ranged"))) return text;
  const prefix = text.slice(0, markers[0].index).trim();
  const want = range === "melee" ? "melee" : "ranged";
  const parts = [];
  markers.forEach((m, i) => {
    if (m[1].toLowerCase() !== want) return;
    const end = markers[i + 1]?.index ?? text.length;
    parts.push(text.slice(m.index + m[0].length, end).trim());
  });
  const label = want === "melee" ? "Melee" : "Ranged";
  return `${prefix ? `${prefix} ` : ""}<em>${label}:</em> ${parts.join(" ")}`.trim();
}

/** Compute the DC to use. */
export function computeDC(original, { pb = 2, mode = "pb" } = {}) {
  const o = Number(original);
  switch (mode) {
    case "original": return o;
    case "original+pb": return o + pb;
    case "max": return Math.max(o, 10 + pb);
    default: return 10 + pb;
  }
}

const ABIL_ALT = Object.keys(ABILITIES).sort((a, b) => b.length - a.length).join("|");
const SKILL_ALT = Object.keys(SKILLS).sort((a, b) => b.length - a.length).map(s => s.replace(/ /g, "\\s+")).join("|");
const KIND_ALT = "saving\\s+throws?|ability\\s+checks?|saves?|checks?";
const SAVE_RE = new RegExp(
  `\\bDC\\s*(\\d+)\\s+(${ABIL_ALT}|${SKILL_ALT})(?:\\s*\\((${SKILL_ALT})\\))?\\s+(${KIND_ALT})\\b`, "gi");
const DMG_ALT = DAMAGE_TYPES.join("|");
const DICE = "\\d*d\\d+(?:\\s*[+-]\\s*\\d+)?";

const norm = s => s.toLowerCase().replace(/\s+/g, " ");

/**
 * Turn plain table text into HTML with dnd5e enrichers.
 * @param {string} text
 * @param {{pb:number, mode:string, range?:string, split?:boolean, plainRolls?:boolean}} ctx
 *   plainRolls: leave damage and dice as text (the module rolls them itself)
 * @returns {{html:string, dcs:number[]}}
 */
export function transformText(text, ctx = {}) {
  if (!text) return { html: "", dcs: [] };
  const dcs = [];
  let t = escapeHTML(String(text).replace(/\*\*/g, ""));
  if (ctx.split !== false) t = pickMeleeRanged(t, ctx.range);

  // "DC 10 Constitution save", "DC 10 dexterity check", "DC 10 Dexterity (Acrobatics) check"
  t = t.replace(SAVE_RE, (m, dcStr, what, skillInParens, kind) => {
    const dc = computeDC(dcStr, ctx);
    dcs.push(dc);
    const w = norm(what);
    const isSave = /^sav/i.test(kind);
    const skill = SKILLS[norm(skillInParens ?? "")] ?? SKILLS[w];
    const ability = ABILITIES[w];
    if (skill) {
      const abil = ability ? ` ability=${ability}` : "";
      return `[[/skill skill=${skill}${abil} dc=${dc} format=long]]`;
    }
    return `[[/${isSave ? "save" : "check"} ability=${ability} dc=${dc} format=long]]`;
  });

  // Bare "DC 15" left over
  t = t.replace(/\bDC\s*(\d+)\b/gi, (m, dcStr) => {
    const dc = computeDC(dcStr, ctx);
    dcs.push(dc);
    return `DC ${dc}`;
  });

  if (ctx.plainRolls) return { html: t, dcs };

  // "1d6 bludgeoning damage"
  t = t.replace(new RegExp(`\\b(${DICE})\\s+(${DMG_ALT})\\s+damage\\b`, "gi"),
    (m, f, type) => `[[/damage ${f.replace(/\s+/g, "")} ${type.toLowerCase()} format=long]]`);
  // "1d6 damage"
  t = t.replace(new RegExp(`\\b(${DICE})\\s+damage\\b`, "gi"),
    (m, f) => `[[/damage ${f.replace(/\s+/g, "")} format=long]]`);
  // Any other dice → inline roll (skip what's already inside [[ ]])
  t = t.replace(new RegExp(`(\\[\\[[^\\]]*\\]\\])|\\b(${DICE})\\b`, "gi"),
    (m, enr, f) => (enr ? enr : `[[/r ${f.replace(/\s+/g, "")}]]`));

  return { html: t, dcs };
}

/** Does the entry ask for an extra set of damage dice? */
export function wantsExtraDice(text) {
  return /additional\s+set\s+of\s+(?:spell\s+)?damage\s+dice/i.test(String(text ?? ""));
}
