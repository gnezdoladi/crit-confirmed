/**
 * What each table row does mechanically, keyed by table and the first number of the row's range.
 * Pure data + pure helpers (no Foundry globals) so it can be unit-tested.
 *
 * Action DSL
 *  { do: "status", who, id, until?, removeOnDamage? }      condition from CONFIG.statusEffects
 *  { do: "exhaustion", who }                                +1 exhaustion level
 *  { do: "speed", who, mult, until }                        movement multiplier (0 or 0.5)
 *  { do: "ac", who, bonus, until }
 *  { do: "roll", who, mode: "advantage"|"disadvantage", vs: "target"|null, spellOnly?, uses?, until }
 *        → who's own attack rolls get advantage/disadvantage
 *  { do: "grant", who, from: "target"|"any", uses?: "once"|"perAttacker", nextRound?, until }
 *        → attacks made against `who` get advantage
 *  { do: "reminder", who, key, icon, until }                icon-only reminder
 *  { do: "initTop" } / { do: "initBottom" } / { do: "endTurn" }
 *  { do: "sleep", formula }
 *  { do: "damage", who, parts: [[formula, type|null], …], half? }
 *  { do: "dropWeapon" }
 *  { do: "test", who, kind: "save"|"check", ability, dc, fail: [...], success: [...] }
 *  { do: "choice", label, actions: [...] }
 *  { melee: [...], ranged: [...] }                          variant by attack range
 *
 * `who` is "self" (attacker) or "target".
 * `until`:
 *   { end: "self"|"target", n }   end of that creature's n-th next turn (n: 0 = current turn of self)
 *   { start: "self"|"target" }    start of that creature's next turn
 *   { roundEnd: n }               end of the n-th next round
 *   { rounds: n }                 n rounds from now (1 minute = 10)
 */

const UNCONSCIOUS = { do: "status", who: "self", id: "unconscious", until: { rounds: 10 }, removeOnDamage: true };

const NEXT_ROUND_FIRST = (from) => ({
  do: "grant", who: "self", from, uses: from === "any" ? "perAttacker" : "once", nextRound: true, until: { roundEnd: 1 }
});
const ALL_ADV_VS_ME = { do: "grant", who: "self", from: "any", until: { end: "self", n: 1 } };

const knockout = (parts, dc) => [
  { do: "status", who: "self", id: "prone" },
  {
    do: "test", who: "self", kind: "save", ability: "con", dc,
    fail: [{ do: "damage", who: "self", parts }, UNCONSCIOUS],
    success: [{ do: "damage", who: "self", parts, half: true }]
  }
];

const COMMON_FUMBLE = {
  2: [NEXT_ROUND_FIRST("target")],
  6: [NEXT_ROUND_FIRST("any")],
  10: [ALL_ADV_VS_ME]
};

export const AUTOMATION = {
  weaponCrit: {
    2: [{ do: "choice", label: "gamble", actions: [
      { do: "roll", who: "self", mode: "advantage", vs: "target", until: { end: "self", n: 1 } },
      ALL_ADV_VS_ME
    ] }],
    6: [{ do: "choice", label: "duel", actions: [
      { do: "roll", who: "self", mode: "advantage", vs: "target", until: { end: "self", n: 1 } },
      { do: "grant", who: "self", from: "target", until: { end: "self", n: 1 } }
    ] }],
    10: [{ do: "roll", who: "self", mode: "advantage", vs: "target", until: { end: "self", n: 1 } }],
    20: [{ do: "initTop" }],
    25: [
      { do: "ac", who: "self", bonus: 2, until: { start: "self" } },
      { do: "reminder", who: "self", key: "saveAdvVsTarget", icon: "icons/svg/upgrade.svg", until: { start: "self" } }
    ],
    75: [{ do: "status", who: "target", id: "prone" }],
    80: [{ do: "status", who: "target", id: "surprised", until: { end: "target", n: 1 } }],
    90: [{ do: "exhaustion", who: "target" }],
    100: [{ do: "exhaustion", who: "target" }]
  },

  weaponFumble: {
    ...COMMON_FUMBLE,
    15: [{
      melee: [
        { do: "status", who: "self", id: "prone" },
        { do: "speed", who: "self", mult: 0, until: { end: "self", n: 0 } },
        { do: "test", who: "target", kind: "check", ability: "dex", dc: 10,
          fail: [{ do: "status", who: "target", id: "prone" }], success: [] }
      ],
      ranged: []
    }],
    20: [
      { do: "status", who: "self", id: "prone" },
      { do: "speed", who: "self", mult: 0, until: { end: "self", n: 0 } }
    ],
    30: [{ do: "roll", who: "self", mode: "disadvantage", vs: "target", uses: "once", until: { rounds: 10 } }],
    40: [{ do: "roll", who: "self", mode: "disadvantage", vs: null, uses: "once", until: { rounds: 10 } }],
    50: [{ do: "test", who: "self", kind: "check", ability: "dex", dc: 10, fail: [{ do: "dropWeapon" }], success: [] }],
    60: [{
      melee: [{ do: "test", who: "self", kind: "check", ability: "dex", dc: 10, fail: [{ do: "dropWeapon" }], success: [] }],
      ranged: []
    }],
    80: [{ do: "endTurn" }, { do: "status", who: "self", id: "surprised", until: { end: "self", n: 1 } }],
    85: [{ do: "endTurn" }, { do: "initBottom" }],
    90: knockout([["1d6", null]], 10),
    95: knockout([["2d6", null]], 15),
    100: [
      { do: "status", who: "self", id: "prone" },
      { do: "damage", who: "self", parts: [["3d6", null]] },
      UNCONSCIOUS
    ]
  },

  spellCrit: {
    2: [{ do: "choice", label: "gambleSpell", actions: [
      { do: "roll", who: "self", mode: "advantage", vs: "target", uses: "once", until: { rounds: 10 } },
      ALL_ADV_VS_ME
    ] }],
    6: [{ do: "choice", label: "duelSpell", actions: [
      { do: "roll", who: "self", mode: "advantage", vs: "target", uses: "once", until: { rounds: 10 } },
      { do: "grant", who: "self", from: "target", until: { end: "self", n: 1 } }
    ] }],
    15: [{ do: "initTop" }],
    20: [{ do: "speed", who: "target", mult: 0.5, until: { end: "target", n: 2 } }],
    30: [{ do: "status", who: "target", id: "prone" }],
    40: [{ do: "status", who: "target", id: "blinded", until: { end: "target", n: 1 } }],
    60: [{ do: "status", who: "target", id: "frightened" }],
    70: [{ do: "status", who: "target", id: "incapacitated", until: { end: "target", n: 1 } }],
    75: [{ do: "sleep", formula: "10d8" }],
    80: [{ do: "status", who: "target", id: "surprised", until: { end: "target", n: 1 } }],
    90: [{ do: "exhaustion", who: "target" }],
    100: [{ do: "exhaustion", who: "target" }]
  },

  spellFumble: {
    ...COMMON_FUMBLE,
    20: [{ do: "status", who: "self", id: "prone" }],
    30: [
      { do: "roll", who: "self", mode: "disadvantage", vs: null, spellOnly: true, until: { end: "self", n: 1 } },
      { do: "reminder", who: "self", key: "enemySaveAdv", icon: "icons/svg/downgrade.svg", until: { end: "self", n: 1 } }
    ],
    50: [{ do: "reminder", who: "self", key: "noMaterial", icon: "icons/svg/book.svg", until: { end: "self", n: 1 } }],
    60: [{ do: "reminder", who: "self", key: "noSomatic", icon: "icons/svg/net.svg", until: { end: "self", n: 1 } }],
    70: [{ do: "reminder", who: "self", key: "noVerbal", icon: "icons/svg/silenced.svg", until: { end: "self", n: 1 } }],
    80: [{ do: "endTurn" }, { do: "initBottom" }],
    85: [{ do: "endTurn" }, { do: "status", who: "self", id: "surprised", until: { end: "self", n: 1 } }],
    90: knockout([["1d6", "bludgeoning"]], 10),
    95: knockout([["1d6", "bludgeoning"], ["1d6", "thunder"]], 15),
    100: [
      { do: "status", who: "self", id: "prone" },
      { do: "damage", who: "self", parts: [["1d6", "bludgeoning"], ["1d6", "thunder"]] },
      UNCONSCIOUS
    ]
  }
};

/** Actions for a row, with melee/ranged variants resolved. */
export function actionsFor(tableKey, rangeStart, range) {
  const list = AUTOMATION[tableKey]?.[rangeStart] ?? [];
  return list.flatMap(a => (a.melee || a.ranged ? (range === "ranged" ? a.ranged : a.melee) ?? [] : [a]));
}

/* -------------------------------------------- */
/*  Combat positions & expiry                   */
/* -------------------------------------------- */

/** Is combat position a strictly after b? Positions are {round, turn}. */
export function after(a, b) {
  if (!a || !b) return false;
  return a.round > b.round || (a.round === b.round && a.turn > b.turn);
}

/**
 * Turn an `until` spec into a stored expiry record.
 * @param {object|null} until
 * @param {{round:number, turn:number}|null} pos   combat position now (null = no combat)
 * @param {{self:string, target:string|null}} uuids
 */
export function makeExpiry(until, pos, uuids) {
  if (!until || !pos) return null;
  if (until.end) {
    const actor = uuids[until.end];
    if (!actor) return null;
    // n = 0 → the current turn of that creature counts, so pretend we applied just before it.
    const at = until.n === 0 ? { round: pos.round, turn: pos.turn - 0.5 } : pos;
    return { kind: "end", actor, after: at, left: Math.max(1, until.n || 1) };
  }
  if (until.start) {
    const actor = uuids[until.start];
    return actor ? { kind: "start", actor, after: pos } : null;
  }
  if (until.roundEnd) return { kind: "round", round: pos.round + until.roundEnd };
  if (until.rounds) return { kind: "at", pos: { round: pos.round + until.rounds, turn: pos.turn } };
  return null;
}

/**
 * Decide what happens to an expiry record on a turn change.
 * @returns {"keep"|"delete"|{left:number, after:object}}  updated record for "end" counters
 */
export function checkExpiry(exp, { prior, current, endedActor, startedActor }) {
  if (!exp) return "keep";
  switch (exp.kind) {
    case "end":
      if (endedActor === exp.actor && after(prior, exp.after)) {
        if (exp.left <= 1) return "delete";
        return { ...exp, left: exp.left - 1, after: prior };
      }
      return "keep";
    case "start":
      return startedActor === exp.actor && after(current, exp.after) ? "delete" : "keep";
    case "round":
      return current.round > exp.round ? "delete" : "keep";
    case "at":
      return (after(current, exp.pos) || (current.round === exp.pos.round && current.turn === exp.pos.turn)) ? "delete" : "keep";
    default:
      return "keep";
  }
}
