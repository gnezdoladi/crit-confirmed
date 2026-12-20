import { actionsFor, makeExpiry, checkExpiry, after } from "./rules.js";
import { computeDC, escapeHTML } from "./text.js";

const ID = "crit-confirmed";
const SOCKET = `module.${ID}`;
const L = (key, data) => (data ? game.i18n.format(`CRITCONF.${key}`, data) : game.i18n.localize(`CRITCONF.${key}`));
const enabled = () => game.settings.get(ID, "automation");
const gen = () => game.release.generation;

/** GM-side work runs one task at a time so flag updates never overwrite each other. */
let queue = Promise.resolve();
const enqueue = (label, fn) => {
  queue = queue.then(fn).catch(err => console.error(`${ID} | ${label} failed`, err));
  return queue;
};

export const isActiveGM = () => game.user.isGM && (!game.users.activeGM || game.users.activeGM.id === game.user.id);

function combatPos() {
  const c = game.combat;
  if (!c?.started) return null;
  return { round: c.round, turn: c.turn };
}

const hpTotal = actor => (Number(actor?.system?.attributes?.hp?.value) || 0) + (Number(actor?.system?.attributes?.hp?.temp) || 0);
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
      case "consume": return consume(data);
      case "resolve": return resolvePending(data);
      case "choice": return takeChoice(data);
      case "undo": return undo(data);
    }
  } catch (err) {
    console.error(`${ID} | ${action} failed`, err);
  }
}

/* -------------------------------------------- */
/*  Card state                                  */
/* -------------------------------------------- */

const emptyState = () => ({
  log: [], pending: [], choices: [],
  undo: { effects: [], exhaustion: [], deferred: [] }, undone: false
});

async function buildCtx(message) {
  const auto = message.flags[ID].auto;
  const get = async uuid => (uuid ? await fromUuid(uuid).catch(() => null) : null);
  return {
    message, auto,
    self: await get(auto.attacker),
    target: await get(auto.target),
    item: await get(auto.item),
    pos: combatPos(),
    state: foundry.utils.deepClone(message.flags[ID].state ?? emptyState())
  };
}

const saveState = ctx => ctx.message.update({ [`flags.${ID}.state`]: ctx.state });
const log = (ctx, text) => ctx.state.log.push(text);

/** New attack card → apply its row's effects (runs on the active GM only). */
async function processCard(message) {
  const ctx = await buildCtx(message);
  const actions = actionsFor(ctx.auto.table, ctx.auto.start, ctx.auto.range);
  ctx.state = emptyState();
  if (!actions.length) return saveState(ctx);
  await runActions(ctx, actions);
  return saveState(ctx);
}

/* -------------------------------------------- */
/*  Effects                                     */
/* -------------------------------------------- */

const CHANGE_MODES = { multiply: 1, add: 2, override: 5 };

function uuidsOf(ctx) {
  return { self: ctx.self?.uuid ?? null, target: ctx.target?.uuid ?? null };
}

async function createStatus(ctx, actor, statusId, { until, removeOnDamage } = {}) {
  const AE = getDocumentClass("ActiveEffect");
  if (!CONFIG.statusEffects.some(s => s.id === statusId)) return;
  const effect = await AE.fromStatusEffect(statusId);
  const data = effect.toObject();
  const staticId = data._id;
  const name = data.name;
  if (actor.statuses?.has(statusId) || (staticId && actor.effects.has(staticId))) {
    log(ctx, L("Auto.Already", { what: name, who: actor.name }));
    return;
  }
  foundry.utils.setProperty(data, `flags.${ID}`, {
    expire: makeExpiry(until, ctx.pos, uuidsOf(ctx)),
    removeOnDamage: !!removeOnDamage,
    hp: removeOnDamage ? hpTotal(actor) : null,
    message: ctx.message.id
  });
  const [created] = await actor.createEmbeddedDocuments("ActiveEffect", [data], { keepId: !!staticId });
  if (created) ctx.state.undo.effects.push(created.uuid);
  log(ctx, L("Auto.Applied", { what: name, who: actor.name }));
}

async function createCustom(ctx, actor, { name, img, changes = [], until, mod = null }) {
  const data = {
    name, img, type: "base", disabled: false, transfer: false,
    flags: { [ID]: { expire: makeExpiry(until, ctx.pos, uuidsOf(ctx)), mod, message: ctx.message.id } }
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
    const actor = a.who === "target" ? ctx.target : ctx.self;
    if (a.who && !actor) {
      log(ctx, L(a.who === "target" ? "Auto.NoTarget" : "Auto.NoActor"));
      continue;
    }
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
      const cur = Number(actor.system.attributes?.exhaustion) || 0;
      const max = CONFIG.DND5E.conditionTypes?.exhaustion?.levels ?? 6;
      const next = Math.min(max, cur + 1);
      await actor.update({ "system.attributes.exhaustion": next });
      ctx.state.undo.exhaustion.push({ actor: actor.uuid, from: cur });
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

    case "roll": {
      if (a.vs === "target" && !ctx.target) return log(ctx, L("Auto.NoTarget"));
      const adv = a.mode === "advantage";
      const key = a.spellOnly ? "DisSpell" : a.vs ? (adv ? "AdvVs" : "DisVs") : (adv ? "AdvAny" : "DisAny");
      return createCustom(ctx, actor, {
        name: L(`Eff.${key}`, { name: targetName }), img: adv ? "icons/svg/upgrade.svg" : "icons/svg/downgrade.svg",
        until: a.until,
        mod: { kind: "self", mode: a.mode, vs: a.vs === "target" ? ctx.target.uuid : null, spellOnly: !!a.spellOnly, uses: a.uses ?? null }
      });
    }

    case "grant": {
      if (a.from === "target" && !ctx.target) return log(ctx, L("Auto.NoTarget"));
      const key = a.from === "target" ? (a.nextRound ? "GrantFromNext" : "GrantFrom") : (a.nextRound ? "GrantAllNext" : "GrantAll");
      return createCustom(ctx, actor, {
        name: L(`Eff.${key}`, { name: targetName }), img: "icons/svg/target.svg", until: a.until,
        mod: {
          kind: "grant", from: a.from === "target" ? ctx.target.uuid : null, uses: a.uses ?? null,
          minRound: a.nextRound && ctx.pos ? ctx.pos.round + 1 : null, usedBy: []
        }
      });
    }

    case "reminder":
      return createCustom(ctx, actor, { name: L(`Eff.${a.key}`, { name: targetName }), img: a.icon, until: a.until });

    case "initTop":
    case "initBottom": {
      const combat = game.combat;
      if (!combat?.started || !ctx.pos) return log(ctx, L("Auto.NoCombat"));
      // "top": after the attacker's current turn ends; "bottom": at the start of the next round
      const after = a.do === "initTop" ? { round: ctx.pos.round, turn: ctx.pos.turn - 0.5 } : ctx.pos;
      const d = { id: foundry.utils.randomID(), op: a.do === "initTop" ? "top" : "bottom", actor: ctx.self.uuid, after };
      const list = [...(combat.getFlag(ID, "deferred") ?? []), d];
      await combat.setFlag(ID, "deferred", list);
      ctx.state.undo.deferred.push({ combat: combat.uuid, id: d.id });
      return log(ctx, L(a.do === "initTop" ? "Auto.InitTop" : "Auto.InitBottom", { who: ctx.self.name }));
    }

    case "endTurn": {
      const combat = game.combat;
      if (!combat?.started) return log(ctx, L("Auto.NoCombat"));
      if (combat.combatant?.actor?.uuid !== ctx.self.uuid) return log(ctx, L("Auto.NotTheirTurn", { who: ctx.self.name }));
      await combat.nextTurn();
      ctx.pos = combatPos();
      return log(ctx, L("Auto.EndTurn", { who: ctx.self.name }));
    }

    case "sleep": {
      if (!ctx.target) return log(ctx, L("Auto.NoTarget"));
      const roll = await new Roll(a.formula).evaluate();
      const hp = Number(ctx.target.system.attributes?.hp?.value) || 0;
      const asleep = hp < roll.total;
      log(ctx, L(asleep ? "Auto.SleepYes" : "Auto.SleepNo", { formula: a.formula, total: roll.total, hp, who: ctx.target.name }));
      if (asleep) {
        const id = CONFIG.statusEffects.some(s => s.id === "sleeping") ? "sleeping" : "unconscious";
        await createStatus(ctx, ctx.target, id, { until: { rounds: 10 }, removeOnDamage: true });
      }
      return;
    }

    case "damage": {
      const rolled = [];
      for (const [formula, type] of a.parts) {
        const roll = await new Roll(formula).evaluate();
        rolled.push({ formula, type, total: roll.total });
      }
      const value = p => (a.half ? Math.floor(p.total / 2) : p.total);
      const typed = rolled.filter(p => p.type);
      const untyped = rolled.filter(p => !p.type).reduce((s, p) => s + value(p), 0);
      if (typed.length) await actor.applyDamage(typed.map(p => ({ value: value(p), type: p.type })));
      if (untyped) await actor.applyDamage(untyped);
      const amount = rolled.reduce((s, p) => s + value(p), 0);
      const formula = rolled.map(p => `${p.formula}${p.type ? ` ${p.type}` : ""} = ${p.total}`).join(", ");
      return log(ctx, L(a.half ? "Auto.DamageHalf" : "Auto.Damage", { who: actor.name, amount, formula }));
    }

    case "dropWeapon": {
      const item = ctx.item;
      if (!item) return log(ctx, L("Auto.NoItem"));
      if (item.system?.equipped) await item.update({ "system.equipped": false });
      return log(ctx, L("Auto.Drop", { who: ctx.self.name, item: item.name }));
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
      ctx.state.choices.push({ label: a.label, actions: a.actions, taken: false });
      return;
  }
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
  log(ctx, L("Auto.ChoiceTaken", { who: ctx.self?.name ?? "?" }));
  await runActions(ctx, choice.actions);
  return saveState(ctx);
}

async function undo({ message: messageId, userId }) {
  if (!game.users.get(userId)?.isGM) return;
  const message = game.messages.get(messageId);
  if (!message) return;
  const ctx = await buildCtx(message);
  const u = ctx.state.undo;
  for (const uuid of u.effects) await (await fromUuid(uuid).catch(() => null))?.delete();
  for (const { actor, from } of u.exhaustion) await (await fromUuid(actor).catch(() => null))?.update({ "system.attributes.exhaustion": from });
  for (const { combat: cu, id } of u.deferred) {
    const combat = await fromUuid(cu).catch(() => null);
    if (combat) await combat.setFlag(ID, "deferred", (combat.getFlag(ID, "deferred") ?? []).filter(d => d.id !== id));
  }
  ctx.state.undone = true;
  ctx.state.pending.forEach(p => { p.resolved ??= "cancelled"; });
  ctx.state.choices.forEach(c => { c.taken = true; });
  log(ctx, L("Auto.Undone"));
  return saveState(ctx);
}

/* -------------------------------------------- */
/*  Combat turn tracking (GM)                   */
/* -------------------------------------------- */

/** Turn changes made by this module itself (re-pointing the turn after re-sorting), to be ignored. */
const internalTurns = new Set();
const turnKey = (combat, round, combatantId) => `${combat.id}:${round}:${combatantId}`;

async function setTurn(combat, idx) {
  const target = combat.turns[idx];
  if (!target || idx === combat.turn) return;
  internalTurns.add(turnKey(combat, combat.round, target.id));
  await combat.update({ turn: idx });
}

async function onTurnChange(combat, prior, current) {
  if (!prior || !current) return;
  const key = turnKey(combat, current.round, current.combatantId);
  if (internalTurns.has(key)) { internalTurns.delete(key); return; }
  if (prior.round === current.round && prior.combatantId === current.combatantId) return;
  const endedActor = combat.combatants.get(prior.combatantId)?.actor?.uuid ?? null;
  const startedActor = combat.combatants.get(current.combatantId)?.actor?.uuid ?? null;
  const info = { prior, current, endedActor, startedActor };

  const actors = new Set(combat.combatants.map(c => c.actor).filter(Boolean));
  for (const actor of actors) {
    for (const effect of [...actor.effects]) {
      const exp = effect.flags?.[ID]?.expire;
      if (!exp) continue;
      const r = checkExpiry(exp, info);
      if (r === "delete") await effect.delete();
      else if (r !== "keep") await effect.update({ [`flags.${ID}.expire`]: r });
    }
  }

  const deferred = combat.getFlag(ID, "deferred") ?? [];
  if (!deferred.length) return;
  const done = new Set();
  for (const d of deferred) {
    const due = (d.op === "top" && endedActor === d.actor && after(prior, d.after))
      || (d.op === "bottom" && current.round > d.after.round);
    if (!due) continue;
    done.add(d.id);
    await moveInitiative(combat, d.actor, d.op, current.round > prior.round);
  }
  if (done.size) await combat.setFlag(ID, "deferred", (combat.getFlag(ID, "deferred") ?? []).filter(d => !done.has(d.id)));
}

async function moveInitiative(combat, actorUuid, op, newRound = false) {
  const combatant = combat.combatants.find(c => c.actor?.uuid === actorUuid);
  if (!combatant) return;
  const values = combat.combatants.map(c => c.initiative).filter(v => Number.isFinite(v));
  if (!values.length) return;
  const currentId = combat.combatant?.id;
  const init = op === "top" ? Math.max(...values) + 1 : Math.min(...values) - 1;
  await combatant.update({ initiative: init });
  if (newRound) {
    // A round has just begun: whoever is first in the new order acts now
    await setTurn(combat, 0);
  } else {
    // Mid-round: keep the turn on the combatant who is acting
    const idx = combat.turns.findIndex(c => c.id === currentId);
    if (currentId && idx >= 0) await setTurn(combat, idx);
  }
}

async function onCombatDeleted(combat) {
  for (const actor of new Set(combat.combatants.map(c => c.actor).filter(Boolean))) {
    const ids = actor.effects.filter(e => e.flags?.[ID]?.expire).map(e => e.id);
    if (ids.length) await actor.deleteEmbeddedDocuments("ActiveEffect", ids);
  }
}

async function onActorUpdated(actor, changes) {
  if (!foundry.utils.hasProperty(changes, "system.attributes.hp")) return;
  const now = hpTotal(actor);
  for (const effect of [...actor.effects]) {
    const f = effect.flags?.[ID];
    if (!f?.removeOnDamage) continue;
    if (now < (f.hp ?? now)) await effect.delete();
    else if (now > (f.hp ?? now)) await effect.update({ [`flags.${ID}.hp`]: now });
  }
}

/* -------------------------------------------- */
/*  Attack rolls: advantage & disadvantage      */
/* -------------------------------------------- */

function onPreRollAttack(config) {
  if (!enabled()) return;
  const activity = config?.subject;
  const attacker = activity?.actor ?? activity?.item?.actor;
  if (!attacker) return;
  const isSpell = activity?.attack?.type?.classification === "spell" || activity?.item?.type === "spell";
  const targets = [...game.user.targets].map(t => t.actor).filter(Boolean);
  const targetUuids = new Set(targets.map(t => t.uuid));
  const round = game.combat?.started ? game.combat.round : 0;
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
      adv = true;
      if (m.uses) items.push({ effect: e.uuid, attacker: attacker.uuid, perAttacker: m.uses === "perAttacker" });
    }
  }
  if (adv) config.advantage = true;
  if (dis) config.disadvantage = true;
  if (items.length) gmRequest("consume", { items });
}

/* -------------------------------------------- */
/*  Saves & checks the card is waiting for      */
/* -------------------------------------------- */

function onTestRolled(kind, rolls, data) {
  if (!enabled()) return;
  const subject = data?.subject;
  const total = rolls?.[0]?.total;
  if (!subject || total == null) return;
  for (const m of game.messages.contents.slice(-50).reverse()) {
    const st = m.flags?.[ID]?.state;
    const p = st?.pending?.find(x => !x.resolved && x.actor === subject.uuid && x.kind === kind && x.ability === data.ability);
    if (p) return gmRequest("resolve", { message: m.id, pending: p.id, total });
  }
}

/* -------------------------------------------- */
/*  Card UI                                     */
/* -------------------------------------------- */

const CHOICE_LABEL = label => L(`Choice.${label}`);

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
    box.innerHTML = `<p class="cc-auto-note">${game.users.activeGM ? L("Auto.Working") : L("Auto.NoGM")}</p>`;
    card.append(box);
    return;
  }
  const parts = [];
  if (st.log.length) parts.push(`<ul class="cc-auto-log">${st.log.map(l => `<li>${escapeHTML(l)}</li>`).join("")}</ul>`);
  for (const p of st.pending) {
    if (p.resolved) continue;
    parts.push(`<p class="cc-auto-wait"><i class="fa-solid fa-hourglass-half"></i> ${escapeHTML(L(p.kind === "save" ? "Auto.WaitSave" : "Auto.WaitCheck", { who: p.actorName, ability: p.abilityName, dc: p.dc }))}</p>`);
  }
  const canChoose = game.user.isGM || ownerOf(flags.auto.attacker);
  st.choices.forEach((c, i) => {
    if (c.taken || !canChoose) return;
    parts.push(`<button type="button" class="cc-btn" data-cc-action="choice" data-cc-index="${i}"><i class="fa-solid fa-hand-point-right"></i> ${escapeHTML(CHOICE_LABEL(c.label))}</button>`);
  });
  const hasUndo = st.undo.effects.length || st.undo.exhaustion.length || st.undo.deferred.length;
  if (game.user.isGM && hasUndo && !st.undone) {
    parts.push(`<button type="button" class="cc-btn cc-undo" data-cc-action="undo"><i class="fa-solid fa-rotate-left"></i> ${L("Auto.Undo")}</button>`);
  }
  if (!parts.length) return;
  box.innerHTML = `<div class="cc-auto-title"><i class="fa-solid fa-gears"></i> ${L("Auto.Title")}</div>${parts.join("")}`;
  card.append(box);

  box.querySelectorAll("[data-cc-action]").forEach(btn => btn.addEventListener("click", ev => {
    ev.preventDefault();
    btn.disabled = true;
    const action = btn.dataset.ccAction;
    if (action === "choice") gmRequest("choice", { message: message.id, index: Number(btn.dataset.ccIndex) });
    else if (action === "undo") gmRequest("undo", { message: message.id });
  }));
}

/* -------------------------------------------- */
/*  Wiring                                      */
/* -------------------------------------------- */

export function registerAutomation() {
  game.socket.on(SOCKET, ({ action, data }) => {
    if (isActiveGM()) enqueue(action, () => handleRequest(action, data));
  });

  Hooks.on("createChatMessage", message => {
    if (!enabled() || !isActiveGM()) return;
    const f = message.flags?.[ID];
    if (f?.auto && !f.state) enqueue("card", () => processCard(message));
  });

  Hooks.on("combatTurnChange", (combat, prior, current) => {
    if (enabled() && isActiveGM()) enqueue("turn", () => onTurnChange(combat, prior, current));
  });
  Hooks.on("deleteCombat", combat => {
    if (enabled() && isActiveGM()) enqueue("combat end", () => onCombatDeleted(combat));
  });
  Hooks.on("updateActor", (actor, changes) => {
    if (enabled() && isActiveGM()) enqueue("damage", () => onActorUpdated(actor, changes));
  });

  Hooks.on("dnd5e.preRollAttack", onPreRollAttack);
  Hooks.on("dnd5e.rollSavingThrow", (rolls, data) => onTestRolled("save", rolls, data));
  Hooks.on("dnd5e.rollAbilityCheck", (rolls, data) => onTestRolled("check", rolls, data));

  Hooks.on(gen() >= 13 ? "renderChatMessageHTML" : "renderChatMessage", onRenderMessage);
}

/** Flags to put on the card so the GM can automate it. */
export function autoFlags({ tableKey, result, range, actor, item, targetUuid, pb, dcMode }) {
  return {
    table: tableKey, start: result.range[0], range,
    attacker: actor?.uuid ?? null, target: targetUuid ?? null, item: item?.uuid ?? null,
    pb, dcMode
  };
}
