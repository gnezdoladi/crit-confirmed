import { actionsFor, makeExpiry, checkExpiry, turnSteps, needsTarget } from "./rules.js";
import { computeDC, escapeHTML } from "./text.js";
import { L } from "./i18n.js";

const ID = "crit-confirmed";
const SOCKET = `module.${ID}`;
const enabled = () => game.settings.get(ID, "automation");
const gen = () => game.release.generation;

/** GM-side work runs one task at a time so flag updates never overwrite each other. */
let queue = Promise.resolve();
const enqueue = (label, fn) => {
  queue = queue.then(fn).catch(err => console.error(`${ID} | ${label} failed`, err));
  return queue;
};

export const isActiveGM = () => game.user.isGM && (!game.users.activeGM || game.users.activeGM.id === game.user.id);

const uuidOf = combatant => combatant?.actor?.uuid ?? null;

/** The started encounter these creatures are fighting in (not just the one the GM is looking at). */
function findCombat(...actorUuids) {
  const started = game.combats.contents.filter(c => c.started);
  for (const uuid of actorUuids.filter(Boolean)) {
    const c = started.find(x => x.combatants.some(y => uuidOf(y) === uuid));
    if (c) return c;
  }
  return game.combat?.started ? game.combat : null;
}

/** Where the fight is right now, in plain data. */
function snapshot(auto) {
  const c = findCombat(auto?.attacker, auto?.target);
  if (!c) return null;
  return { combat: c.id, round: c.round, turn: c.turn ?? 0, current: uuidOf(c.combatant), actors: c.combatants.map(uuidOf) };
}

const hpOf = actor => ({
  value: Number(actor?.system?.attributes?.hp?.value) || 0,
  temp: Number(actor?.system?.attributes?.hp?.temp) || 0
});
/** "+2" / "−2" for people; pass "-" for a value Foundry will compute with. */
const signed = (n, minus = "−") => (n < 0 ? `${minus}${-n}` : `+${n}`);
const hpTotal = actor => { const h = hpOf(actor); return h.value + h.temp; };
const load = async uuid => (uuid ? await fromUuid(uuid).catch(() => null) : null);

/** Every actor that may carry this module's effects, including unlinked tokens. */
function affectedActors(combat) {
  const actors = new Set(game.actors.filter(a => a.effects.some(e => e.flags?.[ID])));
  for (const c of combat?.combatants ?? []) if (c.actor) actors.add(c.actor);
  for (const scene of game.scenes) {
    for (const t of scene.tokens) {
      if (!t.actorLink && t.delta?.effects?.some(e => e.flags?.[ID]) && t.actor) actors.add(t.actor);
    }
  }
  return actors;
}

/** Show a roll with Dice So Nice, unless the card is secret. */
function showDice(ctx, roll) {
  if (!game.dice3d?.showForRoll || ctx.message.whisper?.length || ctx.message.blind) return;
  try { game.dice3d.showForRoll(roll, game.user, true); } catch { /* cosmetic only */ }
}

const ownerOf = uuid => {
  try { return fromUuidSync(uuid)?.isOwner ?? false; } catch { return false; }
};

/* -------------------------------------------- */
/*  Routing to the GM                           */
/* -------------------------------------------- */

function gmRequest(action, data) {
  if (isActiveGM()) return enqueue(action, () => handleRequest(action, { ...data, userId: game.user.id }));
  if (!game.users.activeGM) return ui.notifications.warn(L("Auto.NoGM"));
  game.socket.emit(SOCKET, { action, data: { ...data, userId: game.user.id } });
}

async function handleRequest(action, data) {
  try {
    switch (action) {
      case "consume": return await consume(data);
      case "resolve": return await resolvePending(data);
      case "choice": return await takeChoice(data);
      case "target": return await applyToTarget(data);
      case "process": return await processCard(game.messages.get(data.message));
      case "undo": return await undo(data);
    }
  } catch (err) {
    console.error(`${ID} | ${action} failed`, err);
  }
}

/* -------------------------------------------- */
/*  Card state                                  */
/* -------------------------------------------- */

const emptyState = () => ({
  log: [], pending: [], choices: [], noTarget: [], sleep: null,
  undo: { effects: [], exhaustion: [], deferred: [], hp: [], temp: [], items: [], statuses: [] }, undone: false
});

async function buildCtx(message, snap) {
  const auto = foundry.utils.deepClone(message.flags[ID].auto);
  const state = foundry.utils.mergeObject(emptyState(), foundry.utils.deepClone(message.flags[ID].state ?? {}));
  return {
    message, auto, state,
    self: await load(auto.attacker),
    target: await load(auto.target),
    item: await load(auto.item),
    snap: snap === undefined ? snapshot(auto) : snap
  };
}

const saveState = ctx => ctx.message.update({ [`flags.${ID}.state`]: ctx.state });
const log = (ctx, text) => ctx.state.log.push(text);

/** New attack card → apply its row's effects (runs on the active GM only). */
async function processCard(message, snap) {
  if (!message?.flags?.[ID]?.auto || message.flags[ID].state) return;
  const ctx = await buildCtx(message, snap);
  await runActions(ctx, actionsFor(ctx.auto.table, ctx.auto.start, ctx.auto.range, ctx.auto.fx ?? null));
  return saveState(ctx);
}

/* -------------------------------------------- */
/*  Effects                                     */
/* -------------------------------------------- */

const CHANGE_MODES = { multiply: 1, add: 2, override: 5 };

function uuidsOf(ctx) {
  return { self: ctx.self?.uuid ?? null, target: ctx.target?.uuid ?? null };
}

const expiryFor = (ctx, until) => makeExpiry(until, ctx.snap, uuidsOf(ctx), game.time.worldTime);
const isImmune = (actor, id) => !!actor.system?.traits?.ci?.value?.has?.(id);

async function createStatus(ctx, actor, statusId, { until, removeOnDamage, grace, orReminder, icon } = {}) {
  const AE = getDocumentClass("ActiveEffect");
  if (!CONFIG.statusEffects.some(s => s.id === statusId)) {
    if (orReminder) return createCustom(ctx, actor, { name: L(`Eff.${orReminder}`), img: icon, until });
    return log(ctx, L("Auto.Failed", { what: statusId }));
  }
  const effect = await AE.fromStatusEffect(statusId);
  const data = effect.toObject();
  const staticId = data._id;
  const name = data.name;
  if (actor.statuses?.has(statusId) || (staticId && actor.effects.has(staticId))) {
    log(ctx, L("Auto.Already", { what: name, who: actor.name }));
    return;
  }
  if (isImmune(actor, statusId) || (statusId === "sleeping" && isImmune(actor, "unconscious"))) {
    log(ctx, L("Auto.Immune", { what: name, who: actor.name }));
    return;
  }
  foundry.utils.setProperty(data, `flags.${ID}`, {
    expire: expiryFor(ctx, until),
    removeOnDamage: !!removeOnDamage,
    hp: removeOnDamage ? hpTotal(actor) : null,
    grace: grace ? turnStamp(ctx.snap) : null,
    message: ctx.message.id
  });
  // Falling unconscious also knocks prone; remember that so "undo" can stand the creature up again
  if (["unconscious", "sleeping"].includes(statusId) && !actor.statuses?.has("prone")) {
    ctx.state.undo.statuses.push({ actor: actor.uuid, id: "prone" });
  }
  const [created] = await actor.createEmbeddedDocuments("ActiveEffect", [data], { keepId: !!staticId });
  if (created) ctx.state.undo.effects.push(created.uuid);
  log(ctx, L("Auto.Applied", { what: name, who: actor.name }));
}

/** Identifies "this very turn"; outside combat, the last two minutes. */
const turnStamp = snap => (snap ? { combat: snap.combat, round: snap.round, turn: snap.turn } : { at: Date.now() });
function sameTurn(stamp) {
  if (!stamp) return false;
  if (stamp.at) return Date.now() - stamp.at < 120000;
  const c = game.combats.get(stamp.combat);
  return !!c && c.round === stamp.round && (c.turn ?? 0) === stamp.turn;
}

async function createCustom(ctx, actor, { name, img, changes = [], until, mod = null }) {
  const data = {
    name, img, type: "base", disabled: false, transfer: false,
    flags: { [ID]: { expire: expiryFor(ctx, until), mod, message: ctx.message.id } }
  };
  if (gen() >= 14) {
    data.system = { changes: changes.map(c => ({ ...c, phase: "initial" })) };
    data.showIcon = CONST.ACTIVE_EFFECT_SHOW_ICON?.ALWAYS ?? 2;
  } else {
    data.changes = changes.map(c => ({ key: c.key, value: c.value, mode: CHANGE_MODES[c.type] ?? 2 }));
    data.statuses = [];
  }
  const [created] = await actor.createEmbeddedDocuments("ActiveEffect", [data]);
  if (created) ctx.state.undo.effects.push(created.uuid);
  log(ctx, L("Auto.Applied", { what: name, who: actor.name }));
}

/* -------------------------------------------- */
/*  Actions                                     */
/* -------------------------------------------- */

async function runActions(ctx, actions) {
  for (const a of actions) {
    if (needsTarget(a) && !ctx.target) { ctx.state.noTarget.push(a); continue; }   // the card offers to pick one later
    const actor = a.who === "target" ? ctx.target : ctx.self;
    if (!actor) { log(ctx, L("Auto.NoActor")); continue; }
    try {
      await runAction(ctx, a, actor);
    } catch (err) {
      console.error(`${ID} | action ${a.do} failed`, err);
      log(ctx, L("Auto.Failed", { what: a.do }));
    }
  }
}

async function runAction(ctx, a, actor) {
  const targetName = ctx.target?.name ?? "?";
  switch (a.do) {
    case "status":
      return createStatus(ctx, actor, a.id, a);

    case "exhaustion": {
      if (isImmune(actor, "exhaustion") || !("exhaustion" in (actor.system.attributes ?? {}))) {
        return log(ctx, L("Auto.Immune", { what: CONFIG.DND5E.conditionTypes?.exhaustion?.name ?? "Exhaustion", who: actor.name }));
      }
      const cur = Number(actor.system.attributes.exhaustion) || 0;
      const max = CONFIG.DND5E.conditionTypes?.exhaustion?.levels ?? 6;
      const next = Math.min(max, cur + 1);
      await actor.update({ "system.attributes.exhaustion": next });
      if (next > cur) ctx.state.undo.exhaustion.push({ actor: actor.uuid });
      return log(ctx, L("Auto.Exhaustion", { who: actor.name, level: next }));
    }

    case "speed":
      return createCustom(ctx, actor, {
        name: L(a.mult === 0 ? "Eff.Speed0" : "Eff.SpeedHalf"), img: "icons/svg/anchor.svg", until: a.until,
        changes: [{ key: "system.attributes.movement.multiplier", type: "multiply", value: String(a.mult) }]
      });

    case "ac":
      return createCustom(ctx, actor, {
        name: L("Eff.AC", { bonus: a.bonus, name: targetName }), img: "icons/svg/shield.svg", until: a.until,
        changes: [{ key: "system.attributes.ac.bonus", type: "add", value: `+${a.bonus}` }]
      });

    case "acMod":
      return createCustom(ctx, actor, {
        name: L("Eff.ACMod", { bonus: signed(a.bonus) }), until: a.until,
        img: a.bonus > 0 ? "icons/svg/shield.svg" : "icons/svg/downgrade.svg",
        changes: [{ key: "system.attributes.ac.bonus", type: "add", value: signed(a.bonus, "-") }]
      });

    case "tempHp": {
      const roll = await new Roll(a.formula).evaluate();
      showDice(ctx, roll);
      const before = hpOf(actor).temp;
      if (roll.total > before) {   // temporary Hit Points never add up
        await actor.update({ "system.attributes.hp.temp": roll.total });
        ctx.state.undo.temp.push({ actor: actor.uuid, before });
      }
      return log(ctx, L(roll.total > before ? "Auto.TempHp" : "Auto.TempHpKept", { who: actor.name, formula: a.formula, total: roll.total, before }));
    }

    case "note":
      return log(ctx, a.text);

    case "roll": {
      const adv = a.mode === "advantage";
      const key = a.spellOnly ? "DisSpell" : a.vs ? (adv ? "AdvVs" : "DisVs") : `${adv ? "Adv" : "Dis"}${a.uses ? "Any" : "All"}`;
      return createCustom(ctx, actor, {
        name: L(`Eff.${key}`, { name: targetName }), img: adv ? "icons/svg/upgrade.svg" : "icons/svg/downgrade.svg",
        until: a.until,
        mod: { kind: "self", mode: a.mode, vs: a.vs === "target" ? ctx.target.uuid : null, spellOnly: !!a.spellOnly, uses: a.uses ?? null }
      });
    }

    case "grant": {
      const dis = a.mode === "disadvantage";
      const once = a.uses === "once" ? "Once" : "";
      const key = dis ? "GrantDis" : `${a.from === "target" ? "GrantFrom" : "GrantAll"}${a.nextRound ? "Next" : once}`;
      return createCustom(ctx, actor, {
        name: L(`Eff.${key}`, { name: targetName }), img: dis ? "icons/svg/shield.svg" : "icons/svg/target.svg", until: a.until,
        mod: {
          kind: "grant", mode: a.mode ?? "advantage", from: a.from === "target" ? ctx.target.uuid : null, uses: a.uses ?? null,
          minRound: a.nextRound && ctx.snap ? ctx.snap.round + 1 : null, usedBy: []
        }
      });
    }

    case "reminder":
      return createCustom(ctx, actor, { name: L(`Eff.${a.key}`, { name: targetName }), img: a.icon, until: a.until });

    case "initTop":
    case "initBottom": {
      const combat = game.combats.get(ctx.snap?.combat);
      if (!combat?.combatants.some(c => uuidOf(c) === ctx.self.uuid)) return log(ctx, L("Auto.NoCombat"));
      // "top": when the attacker's turn ends (at once if it isn't their turn); "bottom": when the next round starts
      const top = a.do === "initTop";
      if (top && ctx.snap.current !== ctx.self.uuid) {
        await moveInitiative(combat, ctx.self.uuid, "top");
        return log(ctx, L("Auto.InitTopNow", { who: ctx.self.name }));
      }
      const d = { id: foundry.utils.randomID(), op: top ? "top" : "bottom", actor: ctx.self.uuid, round: ctx.snap.round };
      await combat.setFlag(ID, "deferred", [...(combat.getFlag(ID, "deferred") ?? []), d]);
      ctx.state.undo.deferred.push({ combat: combat.uuid, id: d.id });
      return log(ctx, L(top ? "Auto.InitTop" : "Auto.InitBottom", { who: ctx.self.name }));
    }

    case "endTurn": {
      const combat = game.combats.get(ctx.snap?.combat);
      if (!combat?.started) return log(ctx, L("Auto.NoCombat"));
      if (uuidOf(combat.combatant) !== ctx.self.uuid) return log(ctx, L("Auto.NotTheirTurn", { who: ctx.self.name }));
      await combat.nextTurn();
      return log(ctx, L("Auto.EndTurn", { who: ctx.self.name }));
    }

    case "sleep": {
      const roll = await new Roll(a.formula).evaluate();
      showDice(ctx, roll);
      const hp = hpOf(ctx.target).value;
      const asleep = hp < roll.total;
      log(ctx, L(asleep ? "Auto.SleepYes" : "Auto.SleepNo", { formula: a.formula, total: roll.total, hp, who: ctx.target.name }));
      // The hit's own damage comes after this card: it must not wake the target, and may be what puts it to sleep
      if (asleep) return fallAsleep(ctx, ctx.target, true);
      ctx.state.sleep = { actor: ctx.target.uuid, total: roll.total, stamp: turnStamp(ctx.snap) };
      return;
    }

    case "damage": {
      const rolled = [];
      for (const [raw, type] of a.parts) {
        const formula = raw.replace("{PB}", ctx.auto.pb);
        const roll = await new Roll(formula).evaluate();
        showDice(ctx, roll);
        rolled.push({ formula, type, total: roll.total });
      }
      const before = hpOf(actor);
      const value = p => (a.half ? Math.floor(p.total / 2) : p.total);
      const typed = rolled.filter(p => p.type);
      const untyped = rolled.filter(p => !p.type).reduce((s, p) => s + value(p), 0);
      if (typed.length) await actor.applyDamage(typed.map(p => ({ value: value(p), type: p.type })));
      if (untyped) await actor.applyDamage(untyped);
      // What was really lost, after resistances and immunities
      const now = hpOf(actor);
      const lost = { value: Math.max(0, before.value - now.value), temp: Math.max(0, before.temp - now.temp) };
      const amount = lost.value + lost.temp;
      if (amount) ctx.state.undo.hp.push({ actor: actor.uuid, ...lost });
      const formula = rolled.map(p => `${p.formula}${p.type ? ` ${p.type}` : ""} = ${p.total}`).join(", ");
      return log(ctx, L(a.half ? "Auto.DamageHalf" : "Auto.Damage", { who: actor.name, amount, formula }));
    }

    case "dropWeapon": {
      const item = ctx.item;
      if (!item) return log(ctx, L("Auto.NoItem"));
      if (item.system?.type?.value === "natural") return log(ctx, L("Auto.Natural", { who: ctx.self.name, item: item.name }));
      await unequip(ctx, item);
      return log(ctx, L("Auto.Drop", { who: ctx.self.name, item: item.name }));
    }

    case "disarm": {
      const weapon = ctx.target.items.find(i => i.type === "weapon" && i.system.equipped && i.system.type?.value !== "natural");
      if (!weapon) {
        log(ctx, L("Auto.NoWeapon", { who: ctx.target.name }));
        return runActions(ctx, a.else ?? []);
      }
      const roll = await new Roll("1d6 * 5").evaluate();
      showDice(ctx, roll);
      const dir = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.floor(CONFIG.Dice.randomUniform() * 8) % 8];
      await unequip(ctx, weapon);
      return log(ctx, L("Auto.Flung", { who: ctx.target.name, item: weapon.name, feet: roll.total, dir: L(`Dir.${dir}`) }));
    }

    case "test": {
      const dc = computeDC(a.dc, { pb: ctx.auto.pb, mode: ctx.auto.dcMode });
      const abilityName = CONFIG.DND5E.abilities?.[a.ability]?.label ?? a.ability;
      ctx.state.pending.push({
        id: foundry.utils.randomID(), actor: actor.uuid, actorName: actor.name, kind: a.kind, ability: a.ability,
        abilityName: game.i18n.localize(abilityName), dc, fail: a.fail, success: a.success, who: a.who, resolved: null
      });
      return;
    }

    case "choice":
      ctx.state.choices.push({ label: a.label ?? null, text: a.text ?? null, group: a.group ?? null, actions: a.actions, taken: false });
      return;
  }
}

async function unequip(ctx, item) {
  if (!item.system?.equipped) return;
  await item.update({ "system.equipped": false });
  ctx.state.undo.items.push(item.uuid);
}

function fallAsleep(ctx, actor, grace) {
  const id = CONFIG.statusEffects.some(s => s.id === "sleeping") ? "sleeping" : "unconscious";
  return createStatus(ctx, actor, id, { until: { rounds: 10 }, removeOnDamage: true, grace });
}

/* -------------------------------------------- */
/*  Requests handled by the GM                  */
/* -------------------------------------------- */

async function consume({ items }) {
  for (const it of items ?? []) {
    const effect = await fromUuid(it.effect).catch(() => null);
    if (!effect) continue;
    if (it.perAttacker) {
      const used = [...(effect.flags?.[ID]?.mod?.usedBy ?? [])];
      if (!used.includes(it.attacker)) used.push(it.attacker);
      await effect.update({ [`flags.${ID}.mod.usedBy`]: used });
    } else await effect.delete();
  }
}

async function resolvePending({ message: messageId, pending: pendingId, total }) {
  const message = game.messages.get(messageId);
  if (!message) return;
  const ctx = await buildCtx(message);
  const p = ctx.state.pending.find(x => x.id === pendingId);
  if (!p || p.resolved) return;
  const ok = Number(total) >= p.dc;
  p.resolved = ok ? "success" : "fail";
  p.total = Number(total);
  log(ctx, L(ok ? "Auto.TestOk" : "Auto.TestFail", { who: p.actorName, total, dc: p.dc }));
  await runActions(ctx, ok ? p.success : p.fail);
  return saveState(ctx);
}

async function takeChoice({ message: messageId, index, userId }) {
  const message = game.messages.get(messageId);
  if (!message) return;
  const ctx = await buildCtx(message);
  const choice = ctx.state.choices[index];
  if (!choice || choice.taken) return;
  const user = game.users.get(userId);
  if (!user?.isGM && !ctx.self?.testUserPermission?.(user, "OWNER")) return;
  choice.taken = true;
  if (choice.group) ctx.state.choices.forEach(c => { if (c.group === choice.group) c.taken = true; });
  log(ctx, L("Auto.ChoiceTaken", { who: ctx.self?.name ?? "?", what: choiceLabel(choice) }));
  await runActions(ctx, choice.actions);
  return saveState(ctx);
}

/** The attack had no target: apply what was skipped to the one picked now. */
async function applyToTarget({ message: messageId, target, userId }) {
  const message = game.messages.get(messageId);
  if (!message) return;
  const ctx = await buildCtx(message);
  const user = game.users.get(userId);
  if (!user?.isGM && !ctx.self?.testUserPermission?.(user, "OWNER")) return;
  ctx.target = await load(target);
  if (!ctx.target || !ctx.state.noTarget.length || ctx.state.undone) return;
  ctx.auto.target = target;
  if (!ctx.snap) ctx.snap = snapshot(ctx.auto);
  const actions = ctx.state.noTarget;
  ctx.state.noTarget = [];
  await runActions(ctx, actions);
  return message.update({ [`flags.${ID}`]: { auto: ctx.auto, state: ctx.state } });
}

async function undo({ message: messageId, userId }) {
  if (!game.users.get(userId)?.isGM) return;
  const message = game.messages.get(messageId);
  if (!message) return;
  const ctx = await buildCtx(message);
  if (ctx.state.undone) return;
  const u = ctx.state.undo;
  for (const uuid of u.effects) await (await load(uuid))?.delete();
  for (const { actor, id } of u.statuses) await (await load(actor))?.toggleStatusEffect(id, { active: false });
  for (const { actor } of u.exhaustion) {
    const a = await load(actor);
    if (a) await a.update({ "system.attributes.exhaustion": Math.max(0, (Number(a.system.attributes?.exhaustion) || 0) - 1) });
  }
  for (const { actor, value, temp } of u.hp) {
    const a = await load(actor);
    const hp = a?.system?.attributes?.hp;
    if (!hp) continue;
    const max = Number(hp.effectiveMax ?? hp.max) || Infinity;
    await a.update({
      "system.attributes.hp.value": Math.min(max, hpOf(a).value + value),
      "system.attributes.hp.temp": hpOf(a).temp + temp
    });
  }
  for (const { actor, before } of u.temp) {
    const a = await load(actor);
    if (a) await a.update({ "system.attributes.hp.temp": Math.min(hpOf(a).temp, before) });
  }
  for (const uuid of u.items) await (await load(uuid))?.update({ "system.equipped": true });
  for (const { combat: cu, id } of u.deferred) {
    const combat = await load(cu);
    if (combat) await combat.setFlag(ID, "deferred", (combat.getFlag(ID, "deferred") ?? []).filter(d => d.id !== id));
  }
  ctx.state.undone = true;
  ctx.state.noTarget = [];
  ctx.state.sleep = null;
  ctx.state.pending.forEach(p => { p.resolved ??= "cancelled"; });
  ctx.state.choices.forEach(c => { c.taken = true; });
  log(ctx, L("Auto.Undone"));
  return saveState(ctx);
}

/* -------------------------------------------- */
/*  Combat turn tracking (GM)                   */
/* -------------------------------------------- */

async function onTurnChange(combat, { steps, current }) {
  if (!steps.length) return;
  const info = { combat: combat.id, steps, current };
  for (const actor of affectedActors(combat)) {
    for (const effect of [...actor.effects]) {
      const exp = effect.flags?.[ID]?.expire;
      if (!exp) continue;
      const r = checkExpiry(exp, info);
      if (r === "delete") await effect.delete();
      else if (r !== "keep") await effect.update({ [`flags.${ID}.expire`]: r });
    }
  }

  const deferred = combat.getFlag(ID, "deferred") ?? [];
  const done = new Set();
  for (const d of deferred) {
    const due = d.op === "top"
      ? steps.some(s => s.type === "end" && s.actor === d.actor)
      : current.round > (d.round ?? d.after?.round ?? 0);
    if (!due) continue;
    done.add(d.id);
    await moveInitiative(combat, d.actor, d.op, steps.some(s => s.type === "end" && s.round < current.round));
  }
  if (done.size) await combat.setFlag(ID, "deferred", (combat.getFlag(ID, "deferred") ?? []).filter(d => !done.has(d.id)));
}

async function moveInitiative(combat, actorUuid, op, newRound = false) {
  const combatant = combat.combatants.find(c => uuidOf(c) === actorUuid);
  const others = combat.combatants.filter(c => c !== combatant).map(c => c.initiative).filter(v => Number.isFinite(v));
  if (!combatant || !others.length) return;
  const currentId = combat.combatant?.id;
  const initiative = op === "top" ? Math.max(...others) + 1 : Math.min(...others) - 1;
  if (newRound) {
    // The round has just begun: whoever is first in the new order acts now
    await combatant.update({ initiative });
    const skip = combat.settings?.skipDefeated;
    const first = Math.max(0, combat.turns.findIndex(c => !(skip && c.isDefeated)));
    if (first !== combat.turn) await combat.update({ turn: first });
  } else {
    // Mid-round: the creature that is acting keeps its turn, and no turn begins or ends
    await combatant.update({ initiative }, { turnEvents: false });
    const idx = combat.turns.findIndex(c => c.id === currentId);
    if (idx >= 0 && idx !== combat.turn) await combat.update({ turn: idx }, { turnEvents: false });
  }
}

async function removeWhere(actors, test) {
  for (const actor of actors) {
    const ids = actor.effects.filter(e => e.flags?.[ID]?.expire && test(e.flags[ID].expire)).map(e => e.id);
    if (ids.length) await actor.deleteEmbeddedDocuments("ActiveEffect", ids);
  }
}

const onCombatDeleted = combat => removeWhere(affectedActors(combat), exp => !exp.combat || exp.combat === combat.id);
/** Effects from attacks made outside combat run on world time. */
const onWorldTime = time => removeWhere(affectedActors(), exp => exp.kind === "loose" && time >= exp.time);

async function onActorUpdated(actor) {
  const now = hpTotal(actor);
  for (const effect of [...actor.effects]) {
    const f = effect.flags?.[ID];
    if (!f?.removeOnDamage || f.hp === null) continue;
    if (now < f.hp) {
      if (sameTurn(f.grace)) await effect.update({ [`flags.${ID}.hp`]: now, [`flags.${ID}.grace`]: null });
      else if (hpOf(actor).value > 0) await effect.delete();   // at 0 HP the creature stays down
    } else if (now > f.hp) await effect.update({ [`flags.${ID}.hp`]: now });
  }

  // Sleep dice that were just short: the damage of the same hit may bring the target under the total
  for (const message of game.messages.contents.slice(-30)) {
    const sleep = message.flags?.[ID]?.state?.sleep;
    if (sleep?.actor !== actor.uuid) continue;
    const ctx = await buildCtx(message);
    ctx.state.sleep = null;
    const hp = hpOf(actor).value;
    if (sameTurn(sleep.stamp) && hp > 0 && hp < sleep.total) {
      log(ctx, L("Auto.SleepLate", { total: sleep.total, hp, who: actor.name }));
      await fallAsleep(ctx, actor, false);
    }
    await saveState(ctx);
  }
}

/* -------------------------------------------- */
/*  Attack rolls: advantage & disadvantage      */
/* -------------------------------------------- */

/** One-use effects are spent only when the attack is really rolled, not when its dialog is cancelled. */
const toConsume = new WeakMap();

function onAttackRolled(rolls, data) {
  const items = data?.subject && toConsume.get(data.subject);
  if (!items) return;
  toConsume.delete(data.subject);
  if (rolls?.length) gmRequest("consume", { items });
}

function onPreRollAttack(config) {
  if (!enabled()) return;
  const activity = config?.subject;
  const attacker = activity?.actor ?? activity?.item?.actor;
  if (!attacker) return;
  const isSpell = activity?.attack?.type?.classification === "spell" || activity?.item?.type === "spell";
  const targets = [...game.user.targets].map(t => t.actor).filter(Boolean);
  const targetUuids = new Set(targets.map(t => t.uuid));
  const round = findCombat(attacker.uuid)?.round ?? 0;
  let adv = false;
  let dis = false;
  const items = [];

  for (const e of attacker.effects) {
    const m = e.flags?.[ID]?.mod;
    if (!m || m.kind !== "self" || e.disabled) continue;
    if (m.spellOnly && !isSpell) continue;
    if (m.vs && !targetUuids.has(m.vs)) continue;
    if (m.mode === "advantage") adv = true; else dis = true;
    if (m.uses) items.push({ effect: e.uuid });
  }
  for (const t of targets) {
    for (const e of t.effects) {
      const m = e.flags?.[ID]?.mod;
      if (!m || m.kind !== "grant" || e.disabled) continue;
      if (m.from && m.from !== attacker.uuid) continue;
      if (m.minRound && round < m.minRound) continue;
      if (m.uses === "perAttacker" && m.usedBy?.includes(attacker.uuid)) continue;
      if (m.mode === "disadvantage") dis = true; else adv = true;
      if (m.uses) items.push({ effect: e.uuid, attacker: attacker.uuid, perAttacker: m.uses === "perAttacker" });
    }
  }
  if (adv) config.advantage = true;
  if (dis) config.disadvantage = true;
  if (items.length) toConsume.set(activity, items);
  else toConsume.delete(activity);
}

/* -------------------------------------------- */
/*  Saves & checks the card is waiting for      */
/* -------------------------------------------- */

/**
 * Match a save or check to a card that waits for it. Concentration saves are never taken for one, a roll
 * against another DC is ignored, and a roll without a DC (from the sheet) counts only for a fresh card.
 */
function onTestRolled(kind, rolls, data) {
  if (!enabled()) return;
  const roll = rolls?.[0];
  if (!data?.subject || roll?.total == null || roll.options?.isConcentration) return;
  const target = Number(roll.options?.target) || null;
  for (const m of game.messages.contents.slice(-50).reverse()) {
    const p = m.flags?.[ID]?.state?.pending?.find(x => !x.resolved && x.actor === data.subject.uuid
      && x.kind === kind && x.ability === data.ability && (target ? target === x.dc : Date.now() - m.timestamp < 180000));
    if (p) return gmRequest("resolve", { message: m.id, pending: p.id, total: roll.total });
  }
}

/* -------------------------------------------- */
/*  Card UI                                     */
/* -------------------------------------------- */

const choiceLabel = c => c.text ?? L(`Choice.${c.label}`);

function onRenderMessage(message, html) {
  const el = html instanceof HTMLElement ? html : html?.[0];
  const flags = message.flags?.[ID];
  if (!el || !flags?.auto) return;
  const card = el.querySelector(".crit-confirmed");
  if (!card) return;
  card.querySelector(".cc-auto")?.remove();
  const st = flags.state;
  const box = document.createElement("div");
  box.className = "cc-auto";

  if (!st) {
    if (!enabled()) return;
    // A fresh card is being processed; an old one was rolled while no GM was online
    const stale = Date.now() - message.timestamp > 10000;
    if (stale && game.user.isGM) box.innerHTML = button("process", "fa-play", L("Auto.Process"));
    else box.innerHTML = `<p class="cc-auto-note">${L(game.users.activeGM && !stale ? "Auto.Working" : "Auto.NoGM")}</p>`;
    card.append(box);
    return activate(box, message);
  }
  const parts = [];
  if (st.log.length) parts.push(`<ul class="cc-auto-log">${st.log.map(l => `<li>${escapeHTML(l)}</li>`).join("")}</ul>`);
  for (const p of st.pending) {
    if (p.resolved) continue;
    parts.push(`<p class="cc-auto-wait"><i class="fa-solid fa-hourglass-half"></i> ${escapeHTML(L(p.kind === "save" ? "Auto.WaitSave" : "Auto.WaitCheck", { who: p.actorName, ability: p.abilityName, dc: p.dc }))}</p>`);
    if (game.user.isGM || ownerOf(p.actor)) {
      parts.push(button("test", "fa-dice-d20", L(p.kind === "save" ? "Auto.RollSave" : "Auto.RollCheck", { who: p.actorName }), { pending: p.id }));
    }
  }
  const canChoose = game.user.isGM || ownerOf(flags.auto.attacker);
  if (st.noTarget?.length) {
    parts.push(`<p class="cc-auto-wait"><i class="fa-solid fa-crosshairs"></i> ${escapeHTML(L("Auto.NoTarget"))}</p>`);
    if (canChoose) parts.push(button("target", "fa-crosshairs", L("Auto.ApplyTarget")));
  }
  st.choices.forEach((c, i) => {
    if (c.taken || !canChoose) return;
    parts.push(button("choice", "fa-hand-point-right", choiceLabel(c), { index: i }));
  });
  const hasUndo = Object.values(st.undo).some(list => list.length);
  if (game.user.isGM && hasUndo && !st.undone) {
    parts.push(button("undo", "fa-rotate-left", L("Auto.Undo")));
  }
  if (!parts.length) return;
  box.innerHTML = `<div class="cc-auto-title"><i class="fa-solid fa-gears"></i> ${L("Auto.Title")}</div>${parts.join("")}`;
  card.append(box);

  activate(box, message);
}

const button = (action, icon, label, data = {}) => {
  const attrs = Object.entries(data).map(([k, v]) => ` data-cc-${k}="${escapeHTML(v)}"`).join("");
  return `<button type="button" class="cc-btn cc-${action}" data-cc-action="${action}"${attrs}><i class="fa-solid ${icon}"></i> ${escapeHTML(label)}</button>`;
};

function activate(box, message) {
  box.querySelectorAll("[data-cc-action]").forEach(btn => btn.addEventListener("click", async ev => {
    ev.preventDefault();
    ev.stopPropagation();
    const { ccAction: action, ccIndex, ccPending } = btn.dataset;
    btn.disabled = true;
    if (action === "test") {
      await rollPending(message, ccPending, ev);
      btn.disabled = false;
    } else if (action === "target") {
      const target = [...game.user.targets][0]?.actor?.uuid;
      if (target) return gmRequest("target", { message: message.id, target });
      ui.notifications.warn(L("Auto.PickTarget"));
      btn.disabled = false;
    } else gmRequest(action, { message: message.id, index: Number(ccIndex) });
  }));
}

/** Roll the save or check the card waits for, always for the right creature. */
async function rollPending(message, id, event) {
  const p = message.flags[ID]?.state?.pending?.find(x => x.id === id);
  const actor = p && !p.resolved ? await load(p.actor) : null;
  const config = { ability: p?.ability, target: p?.dc, event };
  if (actor) await (p.kind === "save" ? actor.rollSavingThrow(config) : actor.rollAbilityCheck(config));
}

/* -------------------------------------------- */
/*  Wiring                                      */
/* -------------------------------------------- */

/** Early: the chat log is drawn before "ready". */
export function registerCards() {
  Hooks.on(gen() >= 13 ? "renderChatMessageHTML" : "renderChatMessage", onRenderMessage);
}

export function registerAutomation() {
  game.socket.on(SOCKET, ({ action, data }) => {
    if (isActiveGM()) enqueue(action, () => handleRequest(action, data));
  });

  Hooks.on("createChatMessage", message => {
    if (!enabled() || !isActiveGM()) return;
    const f = message.flags?.[ID];
    if (!f?.auto || f.state) return;
    const snap = snapshot(f.auto);   // as of now, not of when the queue gets to it
    enqueue("card", () => processCard(message, snap));
  });

  Hooks.on("combatTurnChange", (combat, prior, current) => {
    if (!enabled() || !isActiveGM()) return;
    const at = s => ({ round: s?.round ?? 0, turn: s?.turn ?? null, actor: uuidOf(combat.combatants.get(s?.combatantId)) });
    const steps = turnSteps(combat.turns.map(uuidOf), at(prior), at(current));
    enqueue("turn", () => onTurnChange(combat, { steps, current: at(current) }));
  });
  Hooks.on("deleteCombat", combat => {
    if (enabled() && isActiveGM()) enqueue("combat end", () => onCombatDeleted(combat));
  });
  Hooks.on("updateActor", (actor, changes) => {
    if (!enabled() || !isActiveGM() || !foundry.utils.hasProperty(changes, "system.attributes.hp")) return;
    enqueue("damage", () => onActorUpdated(actor));
  });
  Hooks.on("updateWorldTime", time => {
    if (enabled() && isActiveGM()) enqueue("time", () => onWorldTime(time));
  });

  Hooks.on("dnd5e.preRollAttack", onPreRollAttack);
  Hooks.on("dnd5e.rollAttack", onAttackRolled);
  Hooks.on("dnd5e.rollSavingThrow", (rolls, data) => onTestRolled("save", rolls, data));
  Hooks.on("dnd5e.rollAbilityCheck", (rolls, data) => onTestRolled("check", rolls, data));
}

/** Flags to put on the card so the GM can automate it. */
export function autoFlags({ tableKey, result, fx, range, actor, item, targetUuid, pb, dcMode }) {
  return {
    table: tableKey, start: result.range[0], fx: fx ?? null, range,
    attacker: actor?.uuid ?? null, target: targetUuid ?? null, item: item?.uuid ?? null,
    pb, dcMode
  };
}
