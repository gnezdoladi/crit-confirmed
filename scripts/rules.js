import { builtinActions } from "./tables.js";

/**
 * What each table row does mechanically, keyed by table and the first number of the row's range.
 * Pure data + pure helpers (no Foundry globals) so it can be unit-tested.
 *
 * Action DSL
 *  { do: "status", who, id, until?, removeOnDamage?, orReminder? }  condition from CONFIG.statusEffects
 *  { do: "exhaustion", who }                                +1 exhaustion level
 *  { do: "speed", who, mult, until }                        movement multiplier (0 or 0.5)
 *  { do: "ac", who, bonus, until }
 *  { do: "roll", who, mode: "advantage"|"disadvantage", vs: "target"|null, spellOnly?, uses?, until }
 *        → who's own attack rolls get advantage/disadvantage
 *  { do: "grant", who, from: "target"|"any", mode?: "disadvantage", uses?: "once"|"perAttacker", nextRound?, until }
 *        → attacks made against `who` get advantage (or disadvantage)
 *  { do: "reminder", who, key, icon, until }                icon-only reminder
 *  { do: "initTop" } / { do: "initBottom" } / { do: "endTurn" }
 *  { do: "sleep", formula }
 *  { do: "damage", who, parts: [[formula, type|null], …], half? }
 *  { do: "dropWeapon" }                                     attacker drops the weapon used
 *  { do: "disarm", else?: [...] }                          target's weapon is flung 1d6*5 ft away; `else` if it holds none
 *  { do: "test", who, kind: "save"|"check", ability, dc, fail: [...], success: [...] }
 *  { do: "choice", label|text, group?, actions: [...] }     optional button; one per group can be taken
 *  { do: "acMod", who, bonus, until }                      AC against everyone, may be negative
 *  { do: "tempHp", who, formula } / { do: "note", text }
 *  { melee: [...], ranged: [...] }                          variant by attack range
 *
 * `who` is "self" (attacker) or "target".
 * `until`:
 *   { end: "self"|"target", n }   end of that creature's n-th next turn (n: 0 = current turn of self)
 *   { start: "self"|"target" }    start of that creature's next turn
 *   { roundEnd: n }               end of the n-th next round
 *   { rounds: n }                 n rounds from now (1 minute = 10)
 *   { combat: true }              until the encounter ends
 *
 * Rows that end the turn list `endTurn` LAST, so everything else is recorded against the current turn.
 */

const UNCONSCIOUS = { do: "status", who: "self", id: "unconscious", until: { rounds: 10 }, removeOnDamage: true };

const NEXT_ROUND_FIRST = (from) => ({
  do: "grant", who: "self", from, uses: from === "any" ? "perAttacker" : "once", nextRound: true, until: { roundEnd: 1 }
});
const ALL_ADV_VS_ME = { do: "grant", who: "self", from: "any", until: { end: "self", n: 1 } };

const DISENGAGE = { do: "choice", label: "disengage", actions: [
  { do: "status", who: "self", id: "disengage", orReminder: "disengaged", icon: "icons/svg/wing.svg", until: { end: "self", n: 0 } }
] };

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
    15: [DISENGAGE],
    20: [{ do: "initTop" }],
    25: [
      { do: "ac", who: "self", bonus: 2, until: { start: "self" } },
      { do: "reminder", who: "self", key: "saveAdvVsTarget", icon: "icons/svg/upgrade.svg", until: { start: "self" } }
    ],
    40: [
      { do: "choice", label: "grapple", group: "a", actions: [{ do: "status", who: "target", id: "grappled", until: { combat: true } }] },
      { do: "choice", label: "shove", group: "a", actions: [{ do: "status", who: "target", id: "prone" }] }
    ],
    70: [{ do: "choice", label: "dodge", actions: [
      { do: "status", who: "self", id: "dodging", until: { start: "self" } },
      { do: "grant", who: "self", from: "any", mode: "disadvantage", until: { start: "self" } }
    ] }],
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
    80: [{ do: "status", who: "self", id: "surprised", until: { end: "self", n: 1 } }, { do: "endTurn" }],
    85: [{ do: "initBottom" }, { do: "endTurn" }],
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
    10: [DISENGAGE],
    15: [{ do: "initTop" }],
    20: [{ do: "speed", who: "target", mult: 0.5, until: { end: "target", n: 2 } }],
    30: [{ do: "status", who: "target", id: "prone" }],
    40: [{ do: "status", who: "target", id: "blinded", until: { end: "target", n: 1 } }],
    50: [{ do: "disarm" }],
    60: [{ do: "status", who: "target", id: "frightened", until: { combat: true } }],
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
    80: [{ do: "initBottom" }, { do: "endTurn" }],
    85: [{ do: "status", who: "self", id: "surprised", until: { end: "self", n: 1 } }, { do: "endTurn" }],
    90: knockout([["1d6", "bludgeoning"]], 10),
    95: knockout([["1d6", "bludgeoning"], ["1d6", "thunder"]], 15),
    100: [
      { do: "status", who: "self", id: "prone" },
      { do: "damage", who: "self", parts: [["1d6", "bludgeoning"], ["1d6", "thunder"]] },
      UNCONSCIOUS
    ]
  }
};

/**
 * Actions for a row, with melee/ranged variants resolved.
 * @param {string|null} [fx]  row id in the built-in set; "" = a row added to it by hand (no automation)
 */
export function actionsFor(tableKey, rangeStart, range, fx = null) {
  const list = (fx === null ? AUTOMATION[tableKey]?.[rangeStart] : builtinActions(fx)) ?? [];
  return list.flatMap(a => (a.melee || a.ranged ? (range === "ranged" ? a.ranged : a.melee) ?? [] : [a]));
}

/** Does this action need the attack to have a target? */
export const needsTarget = a =>
  a.who === "target" || a.vs === "target" || a.from === "target" || a.do === "sleep" || a.do === "disarm";

/** Does the module itself roll damage (or the sleep dice) for this row? Then the card shows plain text, not buttons. */
export function rollsItself(actions) {
  return (actions ?? []).some(a => ["damage", "sleep", "tempHp", "disarm"].includes(a.do)
    || rollsItself(a.fail) || rollsItself(a.success) || rollsItself(a.actions));
}

/* -------------------------------------------- */
/*  Turn events                                 */
/* -------------------------------------------- */

/**
 * Which creatures' turns ended / started between two combat states. Skipped turns ("Next round",
 * defeated combatants) are included; going back or merely re-sorting ends nobody's turn.
 * @param {(string|null)[]} order   actor UUIDs in initiative order
 * @param {{round:number, turn:number|null, actor:string|null}} prior
 * @param {{round:number, turn:number|null, actor:string|null}} current
 * @returns {{type:"end"|"start", actor:string|null, round:number}[]}
 */
export function turnSteps(order, prior, current) {
  const steps = [];
  const start = { type: "start", actor: current.actor, round: current.round };
  if (!current.round) return steps;
  if (!prior?.round) return [start];
  const pt = prior.turn ?? 0;
  const ct = current.turn ?? 0;
  const forward = current.round > prior.round || (current.round === prior.round && ct > pt);
  if (!forward) {
    const samePlace = current.round === prior.round && ct === pt;
    return samePlace && prior.actor !== current.actor ? [start] : steps;
  }
  steps.push({ type: "end", actor: prior.actor, round: prior.round });
  let round = prior.round;
  let turn = pt + 1;
  for (let guard = 0; guard < 2000; guard++) {
    if (turn >= order.length) { round++; turn = 0; if (!order.length) break; }
    if (round > current.round || (round === current.round && turn >= ct)) break;
    steps.push({ type: "start", actor: order[turn] ?? null, round }, { type: "end", actor: order[turn] ?? null, round });
    turn++;
  }
  steps.push(start);
  return steps;
}

/* -------------------------------------------- */
/*  Expiry                                      */
/* -------------------------------------------- */

const SECONDS_PER_ROUND = 6;

/**
 * Turn an `until` spec into a stored expiry record. Records count turns of a creature rather than
 * remembering positions, so removing or re-sorting combatants never shifts them.
 * @param {object|null} until
 * @param {{combat:string, round:number, turn:number, current:string|null, actors:string[]}|null} snap   null = no combat
 * @param {{self:string, target:string|null}} uuids
 * @param {number} [time]   world time, for effects applied outside combat
 */
export function makeExpiry(until, snap, uuids, time = 0) {
  if (!until) return null;
  const rounds = until.rounds ?? until.roundEnd ?? Math.max(1, until.n ?? 1);
  if (!snap) return { kind: "loose", time: time + rounds * SECONDS_PER_ROUND };
  const base = { combat: snap.combat };
  if (until.combat) return { ...base, kind: "combat" };
  if (until.roundEnd) return { ...base, kind: "round", round: snap.round + until.roundEnd };
  if (until.rounds) return { ...base, kind: "at", pos: { round: snap.round + until.rounds, turn: snap.turn } };

  const type = until.end ? "end" : "start";
  const actor = uuids[until[type]];
  if (!actor) return null;
  // Not in the tracker: nobody will ever end that turn, so fall back to rounds
  if (!snap.actors.includes(actor)) return { ...base, kind: "round", round: snap.round + rounds };
  let left = 1;
  if (type === "end" && until.n !== 0) left = (until.n ?? 1) + (snap.current === actor ? 1 : 0);
  // `max` is a safety net in case the creature leaves the encounter
  return { ...base, kind: type, actor, left, max: snap.round + left + 1 };
}

/**
 * Decide what happens to an expiry record on a turn change.
 * @param {object} exp
 * @param {{combat:string, steps:object[], current:{round:number, turn:number}}} info
 * @returns {"keep"|"delete"|object}  or the updated record
 */
export function checkExpiry(exp, { combat, steps, current }) {
  if (!exp) return "keep";
  if (exp.kind === "loose") return { kind: "round", combat, round: current.round };   // applied just before combat
  if (exp.combat && exp.combat !== combat) return "keep";
  switch (exp.kind) {
    case "end":
    case "start": {
      const n = steps.filter(s => s.type === exp.kind && s.actor === exp.actor).length;
      const left = (exp.left ?? 1) - n;
      if (left <= 0 || (exp.max && current.round > exp.max)) return "delete";
      return n ? { ...exp, left } : "keep";
    }
    case "round":
      return current.round > exp.round ? "delete" : "keep";
    case "at":
      return current.round > exp.pos.round || (current.round === exp.pos.round && (current.turn ?? 0) >= exp.pos.turn)
        ? "delete" : "keep";
    default:
      return "keep";
  }
}
