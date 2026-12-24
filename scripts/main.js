import { parseTableText, transformText, wantsExtraDice, escapeHTML } from "./text.js";
import { registerAutomation, registerCards, autoFlags } from "./automation.js";
import { actionsFor, rollsItself } from "./rules.js";
import { BUILTIN_NAMES, builtinRows, builtinExtraDice } from "./tables.js";
import { L, loadLanguage } from "./i18n.js";

const MODULE_ID = "crit-confirmed";
const TABLE_KEYS = ["weaponCrit", "weaponFumble", "spellCrit", "spellFumble"];
const FOLDER_NAME = "Crit Confirmed";

const setting = key => game.settings.get(MODULE_ID, key);
const TE = () => foundry.applications?.ux?.TextEditor?.implementation ?? globalThis.TextEditor;
const seenRolls = new WeakSet();

/* -------------------------------------------- */
/*  Settings                                    */
/* -------------------------------------------- */

function registerSettings() {
  game.settings.register(MODULE_ID, "tables", {
    scope: "world", config: false, type: Object, default: {}
  });
  // Both sets a world may have; "tables" points at the one in use
  game.settings.register(MODULE_ID, "sets", {
    scope: "world", config: false, type: Object, default: {}
  });
  // Kept in the GM's browser, so a new world gets the tables without pasting them again
  game.settings.register(MODULE_ID, "tableCache", {
    scope: "client", config: false, type: Object, default: {}
  });

  game.settings.registerMenu(MODULE_ID, "tableSet", {
    name: "CRITCONF.Settings.Set.Name",
    label: "CRITCONF.Settings.Set.Label",
    hint: "CRITCONF.Settings.Set.Hint",
    icon: "fa-solid fa-skull",
    type: TableSetApp,
    restricted: true
  });
  game.settings.registerMenu(MODULE_ID, "importer", {
    name: "CRITCONF.Settings.Importer.Name",
    label: "CRITCONF.Settings.Importer.Label",
    hint: "CRITCONF.Settings.Importer.Hint",
    icon: "fa-solid fa-file-import",
    type: ImporterApp,
    restricted: true
  });

  const bool = (key, def) => game.settings.register(MODULE_ID, key, {
    name: `CRITCONF.Settings.${key}.Name`, hint: `CRITCONF.Settings.${key}.Hint`,
    scope: "world", config: true, type: Boolean, default: def
  });
  game.settings.register(MODULE_ID, "language", {
    name: "CRITCONF.Settings.language.Name", hint: "CRITCONF.Settings.language.Hint",
    scope: "world", config: true, type: String, default: "auto",
    choices: { auto: "CRITCONF.Settings.language.auto", ru: "Русский (термины по-английски)", en: "English" },
    onChange: refreshCards
  });
  bool("enableCrits", true);
  bool("enableFumbles", true);

  game.settings.register(MODULE_ID, "dcMode", {
    name: "CRITCONF.Settings.dcMode.Name", hint: "CRITCONF.Settings.dcMode.Hint",
    scope: "world", config: true, type: String, default: "pb",
    choices: {
      pb: "CRITCONF.Settings.dcMode.pb",
      max: "CRITCONF.Settings.dcMode.max",
      "original+pb": "CRITCONF.Settings.dcMode.originalPb",
      original: "CRITCONF.Settings.dcMode.original"
    }
  });

  game.settings.register(MODULE_ID, "applyTo", {
    name: "CRITCONF.Settings.applyTo.Name", hint: "CRITCONF.Settings.applyTo.Hint",
    scope: "world", config: true, type: String, default: "all",
    choices: {
      all: "CRITCONF.Settings.applyTo.all",
      pc: "CRITCONF.Settings.applyTo.pc",
      npc: "CRITCONF.Settings.applyTo.npc"
    }
  });

  bool("automation", true);
  bool("splitMeleeRanged", true);
  bool("extraDice", true);
  bool("gmOnly", false);
}

/** Load the card language, then redraw this module's recent cards. */
async function refreshCards() {
  await loadLanguage();
  for (const m of game.messages?.contents.slice(-30) ?? []) {
    if (m.flags?.[MODULE_ID]?.auto) ui.chat?.updateMessage?.(m);
  }
}

/* -------------------------------------------- */
/*  Detecting crits & fumbles                   */
/* -------------------------------------------- */

function getOutcome(roll) {
  if (!roll) return null;
  if (typeof roll.isCritical === "boolean" || typeof roll.isFumble === "boolean") {
    return roll.isCritical ? "crit" : roll.isFumble ? "fumble" : null;
  }
  const d20 = roll.dice?.find(d => d.faces === 20);
  if (!d20) return null;
  if (d20.total === 20) return "crit";
  if (d20.total === 1) return "fumble";
  return null;
}

function attackKind(item, activity) {
  const cls = activity?.attack?.type?.classification;
  if (cls === "spell") return "spell";
  if (cls) return "weapon";
  const at = item?.system?.actionType;
  if (at === "msak" || at === "rsak") return "spell";
  if (at === "mwak" || at === "rwak") return "weapon";
  return item?.type === "spell" ? "spell" : "weapon";
}

function attackRange(item, activity, mode) {
  if (/^(thrown|ranged)/.test(mode ?? "")) return "ranged";   // a thrown dagger is a melee weapon used at range
  const v = activity?.attack?.type?.value;
  if (v === "melee" || v === "ranged") return v;
  const at = item?.system?.actionType;
  if (at === "mwak" || at === "msak") return "melee";
  if (at === "rwak" || at === "rsak") return "ranged";
  const type = item?.type === "weapon" ? item.system?.type?.value : null;
  if (/R$/.test(type ?? "")) return "ranged";
  return type ? "melee" : null;
}

function safeFromUuidSync(uuid) {
  if (!uuid) return null;
  try { return fromUuidSync(uuid); } catch { return null; }
}

/** Standard dnd5e (no Midi-QOL): watch for attack roll messages. */
async function onCreateChatMessage(message, options, userId) {
  if (userId !== game.user.id) return;
  const flags = message.flags?.dnd5e ?? {};
  const sys = message.system ?? {};
  // dnd5e 6+: attack messages are a system subtype (message.type === "attack");
  // dnd5e 3–5: marked with flags.dnd5e.roll.type === "attack".
  const isAttack = message.type === "attack" || flags.roll?.type === "attack";
  if (!isAttack) return;
  const roll = message.rolls?.[0];
  if (!roll || seenRolls.has(roll)) return;
  seenRolls.add(roll);
  const outcome = getOutcome(roll);
  if (!outcome) return;

  const actor = message.getAssociatedActor?.() ?? ChatMessage.getSpeakerActor(message.speaker);
  const item = message.getAssociatedItem?.()
    ?? safeFromUuidSync(sys.item?.uuid ?? flags.item?.uuid)
    ?? actor?.items?.get(flags.roll?.itemId ?? sys.item?.id ?? flags.item?.id) ?? null;
  const activity = message.getAssociatedActivity?.()
    ?? safeFromUuidSync(sys.activity?.uuid ?? flags.activity?.uuid) ?? null;

  await trigger({
    actor, item, activity, outcome,
    mode: sys.mode ?? roll.options?.attackMode,
    targets: messageTargets(message),
    whisper: message.whisper, blind: message.blind, speaker: message.speaker
  });
}

/** Actor UUIDs of the attack's targets (token actors for unlinked tokens). */
function messageTargets(message) {
  const list = [...(message.system?.targets ?? message.flags?.dnd5e?.targets ?? [])];
  return list.map(t => {
    const token = safeFromUuidSync(t.token ?? t.tokenUuid);
    return token?.actor?.uuid ?? t.actor ?? t.uuid ?? null;
  }).filter(Boolean);
}

/** Midi-QOL: its workflow has the attack roll and crit/fumble flags. */
async function onMidiAttack(workflow) {
  const roll = workflow?.attackRoll;
  if (!roll || seenRolls.has(roll)) return;
  seenRolls.add(roll);
  const outcome = workflow.isCritical ? "crit" : workflow.isFumble ? "fumble" : getOutcome(roll);
  if (!outcome) return;
  await trigger({
    actor: workflow.actor, item: workflow.item, activity: workflow.activity ?? null, outcome,
    targets: [...(workflow.targets ?? [])].map(t => t.actor?.uuid).filter(Boolean),
    speaker: workflow.speaker ?? ChatMessage.getSpeaker({ actor: workflow.actor })
  });
}

/* -------------------------------------------- */
/*  Rolling on the tables                       */
/* -------------------------------------------- */

function defaultTableName(key) {
  return L(`Table.${key}`);
}

async function getTable(key) {
  const uuid = setting("tables")?.[key];
  let table = null;
  if (uuid) table = await fromUuid(uuid).catch(() => null);
  return table ?? game.tables?.getName(defaultTableName(key)) ?? null;
}

function pickResult(table, total) {
  const all = [...table.results];
  const hit = all.find(r => r.range[0] <= total && total <= r.range[1]);
  if (hit) return hit;
  all.sort((a, b) => a.range[0] - b.range[0]);
  return all.filter(r => r.range[0] <= total).pop() ?? all[0] ?? null;
}

const plain = html => new DOMParser().parseFromString(String(html ?? "").replace(/<(br|\/p|\/li|\/div)\b[^>]*>/gi, " "), "text/html")
  .body.textContent.replace(/\s+/g, " ").trim();

/** Read the row as it is in the table now, so edits made by hand in Foundry count. */
function readResult(result) {
  if (game.release.generation >= 13) return { description: plain(result.name), effect: plain(result.description) };
  const f = result.flags?.[MODULE_ID];
  const imported = f && [f.description, f.effect].filter(Boolean).join(" — ") === result.text;
  return imported ? { description: f.description ?? "", effect: f.effect ?? "" } : { description: plain(result.text), effect: "" };
}

/** null = a classic row (automation goes by its number); "" = a row the GM added to the built-in set. */
const isBuiltin = table => !!table?.flags?.[MODULE_ID]?.builtin;
const rowId = (table, result) => (isBuiltin(table) ? result.flags?.[MODULE_ID]?.fx ?? "" : null);

/** "Title. The rest" → a title and a line of mood. */
function headline(html) {
  const m = html.match(/^(.+?)\.\s+(.+)$/);
  if (!m) return html ? `<p class="cc-title">${html}</p>` : "";
  return `<p class="cc-title">${m[1]}</p><p class="cc-flavour">${m[2]}</p>`;
}

/** "Text: • one • two" → a paragraph and a list. */
function bullets(html) {
  const [lead, ...items] = html.split("•").map(s => s.trim());
  return (lead ? `<p class="cc-effect">${lead}</p>` : "")
    + (items.length ? `<ul class="cc-options">${items.map(i => `<li>${i}</li>`).join("")}</ul>` : "");
}

/** Dice of the weapon/spell itself, for "an additional set of damage dice". */
function extraDiceEnrichers(item, activity, mode) {
  // Ask the system first: it knows about cantrip scaling, versatile grip and class features
  try {
    const rolls = activity?.getDamageConfig?.({ attackMode: mode })?.rolls ?? [];
    const dice = rolls.flatMap(r => {
      const type = r.options?.type ?? "";
      const formula = (r.parts ?? []).map(p => Roll.replaceFormulaData(String(p), r.data ?? {}, { missing: "0" })).join(" + ");
      return [...formula.matchAll(/(\d*)d(\d+)/g)].map(m => `[[/damage ${m[1] || 1}d${m[2]}${type ? ` ${type}` : ""} format=long]]`);
    });
    if (dice.length) return dice.join(" + ");
  } catch (err) {
    console.warn(`${MODULE_ID} | falling back to the item's base dice`, err);
  }

  const parts = [];
  const add = (n, d, types) => {
    if (!n || !d) return;
    const type = types ? [...types][0] : "";
    parts.push(`[[/damage ${n}d${d}${type ? ` ${type}` : ""} format=long]]`);
  };
  const fromFormula = (formula, types) => {
    for (const m of String(formula ?? "").matchAll(/(\d+)d(\d+)/g)) add(m[1], m[2], types);
  };
  try {
    const dmg = activity?.damage;
    if (dmg) {
      const base = item?.system?.damage?.base;
      // dnd5e 6+ already lists the base damage among the prepared parts (part.base === true)
      const hasBasePart = (dmg.parts ?? []).some(p => p.base === true);
      if (dmg.includeBase && base && !hasBasePart) add(base.number, base.denomination, base.types);
      for (const p of dmg.parts ?? []) {
        if (p.custom?.enabled) fromFormula(p.custom.formula, p.types);
        else add(p.number, p.denomination, p.types);
      }
    } else if (Array.isArray(item?.system?.damage?.parts)) {
      for (const [formula, type] of item.system.damage.parts) fromFormula(formula, type ? [type] : null);
    }
  } catch (err) {
    console.warn(`${MODULE_ID} | could not read damage dice`, err);
  }
  return parts.join(" + ");
}

/**
 * Roll on the right table and post the card.
 * @param {object} p
 * @param {Actor|null} p.actor
 * @param {Item|null} p.item
 * @param {object|null} p.activity
 * @param {"crit"|"fumble"} p.outcome
 */
async function trigger({ actor, item, activity, outcome, targets, mode, whisper, blind, speaker, row }) {
  if (outcome === "crit" && !setting("enableCrits")) return;
  if (outcome === "fumble" && !setting("enableFumbles")) return;
  const applyTo = setting("applyTo");
  if (actor && applyTo !== "all") {
    const pc = actor.hasPlayerOwner;
    if (applyTo === "pc" && !pc) return;
    if (applyTo === "npc" && pc) return;
  }

  const kind = attackKind(item, activity);
  const key = `${kind}${outcome === "crit" ? "Crit" : "Fumble"}`;
  const table = await getTable(key);
  if (!table) {
    const msg = L("Warn.NoTable", { name: defaultTableName(key) });
    if (game.user.isGM) ui.notifications.warn(msg);
    else console.warn(`${MODULE_ID} | ${msg}`);
    return;
  }

  let roll = await new Roll(table.formula || "1d100").evaluate();
  if (Number.isFinite(row)) roll = await new Roll(String(row)).evaluate();
  const result = pickResult(table, roll.total);
  if (!result) return;

  const { description, effect } = readResult(result);
  const fx = rowId(table, result);
  const pb = Number(actor?.system?.attributes?.prof) || 2;
  const range = attackRange(item, activity, mode);
  const automated = setting("automation") && !!game.users.activeGM;
  const ctx = {
    pb, range,
    mode: setting("dcMode"),
    split: setting("splitMeleeRanged"),
    // Damage the module applies itself must not also be a button, or it gets dealt twice
    plainRolls: automated && rollsItself(actionsFor(key, result.range[0], range, fx))
  };
  const fill = text => text.replaceAll("{PB}", pb);
  const desc = transformText(fill(description), ctx);
  const eff = transformText(fill(effect), ctx);
  const dcs = [...desc.dcs, ...eff.dcs];

  let extra = "";
  const wantsExtra = fx === null ? wantsExtraDice(`${description} ${effect}`) : builtinExtraDice(fx);
  if (outcome === "crit" && setting("extraDice") && wantsExtra) {
    const label = `${typeof wantsExtra === "string" ? `${wantsExtra}. ` : ""}${L("Card.ExtraDice")}`;
    const dice = extraDiceEnrichers(item, activity, mode);
    if (dice) extra = `<p class="cc-extra"><i class="fa-solid fa-dice"></i> ${escapeHTML(label)}: ${dice}</p>`;
  }

  const title = outcome === "crit" ? L("Card.Crit") : L("Card.Fumble");
  const icon = outcome === "crit" ? "fa-burst" : "fa-face-dizzy";
  const who = actor ? escapeHTML(actor.name) : "";
  const what = item ? escapeHTML(item.name) : "";
  const dcNote = dcs.length && ctx.mode !== "original"
    ? `<footer class="cc-dc">${L(`Card.DC.${ctx.mode === "pb" ? "pb" : "other"}`, { pb, dc: 10 + pb })}</footer>`
    : "";

  const content = `
    <div class="crit-confirmed cc-${outcome}${fx === null ? "" : " cc-dark"}">
      <header class="cc-header"><i class="fa-solid ${icon}"></i><h3>${title}</h3></header>
      <div class="cc-meta">${[who, what].filter(Boolean).join(" · ")}${who || what ? " — " : ""}${escapeHTML(table.name)}, d100 = <strong>${roll.total}</strong></div>
      ${fx === null ? (desc.html ? `<p class="cc-desc">${desc.html}</p>` : "") : headline(desc.html)}
      ${bullets(eff.html)}
      ${extra}
      ${dcNote}
    </div>`;

  const enriched = await TE().enrichHTML(content, { rollData: actor?.getRollData?.() ?? {} });
  const data = {
    speaker: speaker ?? ChatMessage.getSpeaker({ actor }),
    content: enriched,
    rolls: [roll],
    sound: CONFIG.sounds.dice,
    flags: { [MODULE_ID]: { outcome, table: key, result: roll.total } }
  };
  if (setting("automation")) {
    const targetUuid = (targets?.length ? targets : [...game.user.targets].map(t => t.actor?.uuid)).find(Boolean) ?? null;
    data.flags[MODULE_ID].auto = autoFlags({
      tableKey: key, result, fx, range: ctx.range, actor, item, targetUuid, pb, dcMode: ctx.mode
    });
  }
  if (setting("gmOnly")) data.whisper = ChatMessage.getWhisperRecipients("GM").map(u => u.id);
  else if (whisper?.length) { data.whisper = whisper; data.blind = !!blind; }
  return ChatMessage.create(data);
}

/* -------------------------------------------- */
/*  Importer                                    */
/* -------------------------------------------- */

function resultData(row) {
  const data = {
    type: CONST.TABLE_RESULT_TYPES?.TEXT ?? "text",
    range: row.range,
    weight: row.range[1] - row.range[0] + 1,
    flags: { [MODULE_ID]: { description: row.description, effect: row.effect, ...(row.fx ? { fx: row.fx } : {}) } }
  };
  if (game.release.generation >= 13) {
    data.name = row.description || row.effect;
    data.description = row.description ? row.effect : "";
  } else {
    data.text = [row.description, row.effect].filter(Boolean).join(" — ");
  }
  return data;
}

async function getFolder() {
  return game.folders.find(f => f.type === "RollTable" && f.name === FOLDER_NAME)
    ?? Folder.create({ name: FOLDER_NAME, type: "RollTable" });
}

/**
 * Build/refresh RollTables from pasted text.
 * @param {Record<string,string>} texts  keyed by weaponCrit, weaponFumble, spellCrit, spellFumble
 */
async function importTables(texts) {
  if (!game.user.isGM) return ui.notifications.error(L("Warn.GMOnly"));
  const parsed = {};
  for (const key of TABLE_KEYS) {
    const raw = texts?.[key];
    if (!raw?.trim()) continue;
    const table = parseTableText(raw);
    if (table.rows.length < 2) ui.notifications.error(L("Warn.ParseFailed", { name: defaultTableName(key) }));
    else parsed[key] = table;
  }
  const report = await writeTables(parsed);
  if (report.length) ui.notifications.info(report.join(" "), { permanent: true });
  else ui.notifications.warn(L("Warn.NothingImported"));
  await cacheTables();
}

const tableFrom = async uuid => (uuid ? await fromUuid(uuid).catch(() => null) : null);

/** The world's table of the wanted set (built-in or classic), whichever set is in use now. */
async function findTable(key, builtin) {
  const candidates = [await getTable(key), await tableFrom(setting("sets")?.[builtin ? "builtin" : "classic"]?.[key])];
  return candidates.find(t => t && isBuiltin(t) === builtin) ?? null;
}

/** Remember which tables make up which set, so the GM can switch between them. */
async function rememberSets() {
  const sets = foundry.utils.deepClone(setting("sets") ?? {});
  for (const key of TABLE_KEYS) {
    const table = await getTable(key);
    if (table) (sets[isBuiltin(table) ? "builtin" : "classic"] ??= {})[key] = table.uuid;
  }
  await game.settings.set(MODULE_ID, "sets", sets);
}

/**
 * Create or refill RollTables and put them in use. The other set, if the world has one, is left alone.
 * @param {Record<string,{rows:object[],gapsFixed?:number,builtin?:boolean,name?:string}>} tables
 */
async function writeTables(tables) {
  await rememberSets();
  const stored = foundry.utils.deepClone(setting("tables") ?? {});
  const report = [];
  for (const [key, { rows, gapsFixed = 0, builtin = false, name }] of Object.entries(tables)) {
    const results = rows.map(resultData);
    let table = await findTable(key, builtin);
    if (table) {
      await table.deleteEmbeddedDocuments("TableResult", table.results.map(r => r.id));
      await table.createEmbeddedDocuments("TableResult", results);
      await table.update({ formula: "1d100" });
    } else {
      const folder = await getFolder();
      table = await RollTable.create({
        name: name ?? (builtin ? BUILTIN_NAMES[key] : defaultTableName(key)), folder: folder.id, formula: "1d100",
        replacement: true, displayRoll: true, results, flags: { [MODULE_ID]: { builtin } }
      });
    }
    stored[key] = table.uuid;
    report.push(L("Import.Done", { name: table.name, n: rows.length, gaps: gapsFixed }));
  }
  await game.settings.set(MODULE_ID, "tables", stored);
  await rememberSets();
  return report;
}

/** Put the module's own set in use. Hand edits in it are lost only if it is installed again. */
async function installBuiltin() {
  if (!game.user.isGM) return ui.notifications.error(L("Warn.GMOnly"));
  await writeTables(Object.fromEntries(TABLE_KEYS.map(key => [key, { rows: builtinRows(key), builtin: true }])));
  if (setting("language") === "auto") await game.settings.set(MODULE_ID, "language", "ru");
  await cacheTables();
  ui.notifications.info(L("Set.Installed"));
}

/** Switch to a set the world already has. @param {"builtin"|"classic"} which */
async function useSet(which) {
  if (!game.user.isGM) return ui.notifications.error(L("Warn.GMOnly"));
  await rememberSets();
  const found = {};
  for (const key of TABLE_KEYS) found[key] = await tableFrom(setting("sets")?.[which]?.[key]);
  if (!Object.values(found).every(Boolean)) {
    return which === "builtin" ? installBuiltin() : ui.notifications.warn(L("Set.NoClassic"));
  }
  await game.settings.set(MODULE_ID, "tables", Object.fromEntries(TABLE_KEYS.map(k => [k, found[k].uuid])));
  await cacheTables();
  ui.notifications.info(L(which === "builtin" ? "Set.UsingBuiltin" : "Set.UsingClassic"));
}

/** Remember this world's tables (with any manual edits) in the browser. */
async function cacheTables() {
  const cache = {};
  for (const key of TABLE_KEYS) {
    const table = await getTable(key);
    if (!table?.results.size) return;   // only a complete set is worth keeping
    cache[key] = {
      name: table.name, builtin: isBuiltin(table),
      rows: [...table.results].map(r => ({ range: [...r.range], ...readResult(r), fx: r.flags?.[MODULE_ID]?.fx }))
    };
  }
  await game.settings.set(MODULE_ID, "tableCache", cache);
}

/** First run in a world: bring the tables over from another one, or install the module's own. */
async function prepareTables() {
  const present = await Promise.all(TABLE_KEYS.map(getTable));
  if (present.every(Boolean)) return cacheTables();
  if (present.some(Boolean)) return;
  const cache = setting("tableCache") ?? {};
  if (!TABLE_KEYS.every(k => cache[k]?.rows?.length)) return installBuiltin();
  await writeTables(cache);
  ui.notifications.info(L("Import.Copied"), { permanent: true });
}

const AppV2 = foundry.applications.api.ApplicationV2;

class ImporterApp extends AppV2 {
  static DEFAULT_OPTIONS = {
    id: "crit-confirmed-importer",
    tag: "form",
    classes: ["crit-confirmed-importer"],
    window: { title: "CRITCONF.Import.Title", icon: "fa-solid fa-file-import", resizable: true },
    position: { width: 760, height: 720 },
    form: { handler: ImporterApp.#onSubmit, closeOnSubmit: true }
  };

  async _renderHTML() {
    const blocks = TABLE_KEYS.map(key => `
      <div class="form-group stacked">
        <label for="cc-${key}">${defaultTableName(key)}</label>
        <textarea id="cc-${key}" name="${key}" rows="7" spellcheck="false"
          placeholder="1&#9;Description&#9;Effect&#10;2-5&#9;…"></textarea>
      </div>`).join("");
    return `
      <section class="cc-importer">
        <p class="hint">${L("Import.Hint")}</p>
        ${blocks}
      </section>
      <footer class="form-footer">
        <button type="submit"><i class="fa-solid fa-file-import"></i> ${L("Import.Button")}</button>
      </footer>`;
  }

  _replaceHTML(result, content) {
    content.innerHTML = result;
  }

  static async #onSubmit(event, form, formData) {
    await importTables(formData.object);
  }
}

/** Which set of tables this world uses. */
class TableSetApp extends AppV2 {
  static DEFAULT_OPTIONS = {
    id: "crit-confirmed-set",
    classes: ["crit-confirmed-importer"],
    window: { title: "CRITCONF.Settings.Set.Name", icon: "fa-solid fa-skull" },
    position: { width: 460 },
    actions: {
      builtin: async function () { await useSet("builtin"); this.close(); },
      classic: async function () { await useSet("classic"); this.close(); },
      reset: async function () { await installBuiltin(); this.close(); }
    }
  };

  async _renderHTML() {
    const btn = (action, icon) => `<button type="button" data-action="${action}"><i class="fa-solid ${icon}"></i> ${L(`Set.${action}`)}</button>`;
    return `<p>${L("Set.Hint")}</p>${btn("builtin", "fa-skull")}${btn("classic", "fa-scroll")}${btn("reset", "fa-rotate-left")}`;
  }

  _replaceHTML(result, content) {
    content.innerHTML = result;
  }
}

/* -------------------------------------------- */
/*  Manual test                                 */
/* -------------------------------------------- */

/**
 * game.modules.get("crit-confirmed").api.test({ kind: "spell", outcome: "fumble", range: "ranged" })
 * Uses the selected token's actor (or your character).
 */
async function test({ kind = "weapon", outcome = "crit", range = "melee", row } = {}) {
  if (!game.user.isGM) return ui.notifications.warn(L("Warn.GMOnly"));
  const actor = canvas?.tokens?.controlled?.[0]?.actor ?? game.user.character ?? null;
  const activity = { attack: { type: { classification: kind === "spell" ? "spell" : "weapon", value: range } } };
  const targets = [...game.user.targets].map(t => t.actor?.uuid).filter(Boolean);
  return trigger({ actor, item: null, activity, outcome, targets, row });
}

/* -------------------------------------------- */
/*  Hooks                                       */
/* -------------------------------------------- */

Hooks.once("init", () => {
  registerSettings();
  registerCards();
});

Hooks.once("ready", () => {
  refreshCards();
  registerAutomation();
  game.modules.get(MODULE_ID).api = { importTables, installBuiltin, useSet, openImporter: () => new ImporterApp().render(true), test, trigger };
  if (game.modules.get("midi-qol")?.active) Hooks.on("midi-qol.AttackRollComplete", onMidiAttack);
  else Hooks.on("createChatMessage", onCreateChatMessage);

  if (game.user.isGM && game.users.activeGM?.id === game.user.id) {
    prepareTables().catch(err => console.error(`${MODULE_ID} | could not prepare the tables`, err));
  }
});
