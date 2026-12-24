/** Card and log strings, in the language chosen for the world rather than in the language of Foundry's interface. */
const ID = "crit-confirmed";
let own = null;

export const L = (key, data) => {
  const text = key.split(".").reduce((o, k) => o?.[k], own?.CRITCONF);
  if (typeof text !== "string") return data ? game.i18n.format(`CRITCONF.${key}`, data) : game.i18n.localize(`CRITCONF.${key}`);
  return data ? text.replace(/\{(\w+)\}/g, (m, k) => data[k] ?? m) : text;
};

export async function loadLanguage() {
  const lang = game.settings.get(ID, "language");
  own = null;
  if (!["ru", "en"].includes(lang) || lang === game.i18n.lang) return;
  try {
    const res = await fetch(foundry.utils.getRoute(`modules/${ID}/lang/${lang}.json`));
    if (res.ok) own = await res.json();
  } catch (err) {
    console.warn(`${ID} | could not load ${lang}.json`, err);
  }
}
