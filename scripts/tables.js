/**
 * The module's own tables ("Пепел и кровь"): Russian text with English rules terms, D&D 2024.
 * Row: [id, from, to, title, flavour, effect, actions, extra damage dice?] (extra: true, or the name of the option they belong to)
 * `{PB}` in texts and dice is the attacker's proficiency bonus. DC 10 is written as the base: the
 * module turns it into 10 + PB. Actions use the DSL from rules.js.
 */
const T1 = { end: "target", n: 1 };       // end of the target's next turn
const S1 = { end: "self", n: 1 };         // end of the attacker's next turn
const NOW = { end: "self", n: 0 };        // end of this turn
const S0 = { start: "self" };             // start of the attacker's next turn

const st = (who, id, until) => ({ do: "status", who, id, until });
const pick = (text, ...actions) => ({ do: "choice", group: "pick", text, actions });
const note = text => ({ do: "note", text });
const save = (who, ability, fail, success = []) => ({ do: "test", who, kind: "save", ability, dc: 10, fail, success });
const dmg = (who, formula, type = null, half = false) => ({ do: "damage", who, parts: [[formula, type]], half });
const speed = (who, mult, until) => ({ do: "speed", who, mult, until });
const ac = (who, bonus, until) => ({ do: "acMod", who, bonus, until });
const remind = (who, key, until, icon = "icons/svg/downgrade.svg") => ({ do: "reminder", who, key, icon, until });
const noReact = (who, until) => remind(who, "noReactions", until, "icons/svg/paralysis.svg");
const ownRoll = (who, mode, until, once = true, vs = null) => ({ do: "roll", who, mode, vs, uses: once ? "once" : null, until });
const openTo = (who, until, once = false) => ({ do: "grant", who, from: "any", uses: once ? "once" : null, until });

const NEXT_ON_TARGET = openTo("target", S1, true);
const NEXT_ON_ME = { do: "grant", who: "self", from: "target", uses: "once", until: T1 };
const DODGE = [{ do: "status", who: "self", id: "dodging", until: S0 },
  { do: "grant", who: "self", from: "any", mode: "disadvantage", until: S0 }];
const DISENGAGE = [{ do: "status", who: "self", id: "disengage", orReminder: "disengaged", icon: "icons/svg/wing.svg", until: NOW }];
const PINNED = [st("target", "prone"), speed("target", 0, T1)];

export const BUILTIN = {
  weaponCrit: [
    ["wc-breach", 1, 6, "Брешь", "Удар сминает защиту, и на один вдох врага видно насквозь.",
      "Следующая атака по цели до конца твоего следующего хода получает advantage, кто бы ни бил.", [NEXT_ON_TARGET]],
    ["wc-blood", 7, 12, "Запах крови", "Кровь бьёт в ноздри. Остальной мир гаснет.",
      "Выбери одно: • Ярость: advantage на твои атаки по цели до конца твоего следующего хода, но и все атаки по тебе получают advantage. • Холодный расчёт: +2 AC до начала твоего следующего хода.",
      [pick("Ярость", ownRoll("self", "advantage", S1, false, "target"), openTo("self", S1)), pick("Холодный расчёт", ac("self", 2, S0))]],
    ["wc-shadow", 13, 18, "Шаг в тень", "Враг ещё смотрит туда, где тебя уже нет.",
      "Бесплатно, на выбор: • Disengage до конца этого хода. • Dodge до начала твоего следующего хода.",
      [pick("Disengage", ...DISENGAGE), pick("Dodge", ...DODGE)]],
    ["wc-fingers", 19, 24, "По пальцам", "Хруст слышен даже сквозь бой.",
      "Оружие цели отлетает на 1d6 × 5 футов. Если выбивать нечего, цель получает disadvantage на следующую атаку.",
      [{ do: "disarm", else: [ownRoll("target", "disadvantage", T1)] }]],
    ["wc-knee", 25, 30, "Подломленные ноги", "Враг делает шаг, которого больше нет.",
      "Выбери одно: • Цель падает Prone. • Speed цели 0 до конца её следующего хода.",
      [pick("Prone", st("target", "prone")), pick("Speed 0", speed("target", 0, T1))]],
    ["wc-eyes", 31, 36, "Глаза мертвеца", "Цель видит в твоих глазах собственные похороны.",
      "DC 10 Wisdom saving throw для цели. Провал: Frightened до конца её следующего хода.",
      [save("target", "wis", [st("target", "frightened", T1)])]],
    ["wc-tempo", 37, 42, "Чужой пульс", "Бой замедляется. Ты слышишь, как бьётся каждое сердце на этом поле.",
      "После этого хода ты переходишь на вершину initiative.", [{ do: "initTop" }]],
    ["wc-blind", 43, 48, "Кровь в глаза", "Рассечённая бровь заливает лицо горячим и красным.",
      "DC 10 Constitution saving throw для цели. Провал: Blinded до конца её следующего хода. Успех: disadvantage на её следующую атаку.",
      [save("target", "con", [st("target", "blinded", T1)], [ownRoll("target", "disadvantage", T1)])]],
    ["wc-crack", 49, 54, "Трещина", "Сталь, кость, чешуя: однажды трескается всё.",
      "−2 AC цели до конца твоего следующего хода.", [ac("target", -2, S1)]],
    ["wc-shock", 55, 60, "Болевой шок", "Крика нет. Только открытый рот и белые от боли глаза.",
      "До конца следующего хода цели её Speed вдвое меньше и ей недоступны Reactions.", [speed("target", 0.5, T1), noReact("target", T1)]],
    ["wc-second", 61, 66, "Второе дыхание", "Сердце колотит в рёбра, и боль уходит на потом.",
      "Ты получаешь 2d6 temporary Hit Points.", [{ do: "tempHp", who: "self", formula: "2d6" }]],
    ["wc-grasp", 67, 72, "Мёртвая хватка", "Между вами не остаётся воздуха.",
      "Выбери одно: • Цель Grappled (escape DC как у Unarmed Strike), если она в пределах досягаемости. • Цель отбрасывает на 10 футов от тебя.",
      [pick("Grapple", st("target", "grappled", { combat: true })), pick("Отбросить на 10 футов", note("Передвинь цель на 10 футов."))]],
    ["wc-wound", 73, 78, "Открытая рана", "Кровь выходит толчками, в такт сердцу.",
      "Цель сразу получает ещё {PB}d6 урона, сопротивления не помогают.", [dmg("target", "{PB}d6")]],
    ["wc-fork", 79, 84, "Куда войдёт сталь", "Время густеет, как смола. Решать тебе.",
      "Выбери одно: • Сердце: ещё один набор костей урона (кнопка ниже). • Горло: цель не может использовать Verbal components и Reactions до конца её следующего хода. • Сухожилия: Prone, и Speed 0 до конца её следующего хода.",
      [pick("Сердце", note("Брось дополнительные кости урона.")), pick("Горло", remind("target", "noVerbal", T1, "icons/svg/silenced.svg"), noReact("target", T1)), pick("Сухожилия", ...PINNED)], "Сердце"],
    ["wc-cruel", 85, 90, "Жестокость", "Удар проходит туда, куда не должен проходить ни один удар.",
      "Брось ещё один набор костей урона.", [], true],
    ["wc-break", 91, 95, "Перелом", "Что-то внутри ломается и уже не встаёт на место.",
      "Брось ещё один набор костей урона. Цель получает 1 уровень Exhaustion.", [{ do: "exhaustion", who: "target" }], true],
    ["wc-scar", 96, 99, "Шрам на память", "Это место будет ныть к непогоде. Если будет кому ныть.",
      "Брось ещё один набор костей урона. Шрам останется навсегда, увечья не будет. Выбери одно: • Глаз: Blinded до конца следующего хода цели. • Рука: disadvantage на все её атаки до конца её следующего хода. • Нога: Speed вдвое меньше до конца боя.",
      [pick("Глаз", st("target", "blinded", T1)), pick("Рука", ownRoll("target", "disadvantage", T1, false)), pick("Нога", speed("target", 0.5, { combat: true }))], true],
    ["wc-silence", 100, 100, "Тишина", "На миг смолкает всё. Даже раненые перестают кричать.",
      "Брось ещё один набор костей урона. Цель Stunned до конца её следующего хода и получает 1 уровень Exhaustion.",
      [st("target", "stunned", T1), { do: "exhaustion", who: "target" }], true]
  ],

  weaponFumble: [
    ["wf-air", 1, 6, "Мимо", "Удар рассекает пустоту, и враг это слышит.",
      "Следующая атака цели по тебе до конца её следующего хода получает advantage.", [NEXT_ON_ME]],
    ["wf-ground", 7, 12, "Земля уходит", "Под ногой грязь, кровь или чья-то рука. Решать надо сейчас.",
      "Выбери одно: • Упасть Prone. • Устоять: Speed 0 до конца этого хода и −2 AC до начала твоего следующего хода.",
      [pick("Упасть", st("self", "prone")), pick("Устоять", speed("self", 0, NOW), ac("self", -2, S0))]],
    ["wf-open", 13, 18, "Нараспашку", "Замах уводит слишком далеко. Рёбра открыты всем.",
      "−2 AC до начала твоего следующего хода.", [ac("self", -2, S0)]],
    ["wf-grip", 19, 24, "Скользкая рукоять", "Кровь на ладонях. Возможно, твоя.",
      "DC 10 Dexterity saving throw. Провал: оружие падает у твоих ног. Успех: удержано, но следующая атака с disadvantage.",
      [save("self", "dex", [{ do: "dropWeapon" }], [ownRoll("self", "disadvantage", S1)])]],
    ["wf-doubt", 25, 30, "Тень сомнения", "На один удар сердца видно, чем закончится этот бой.",
      "Выбери одно: • Поверить увиденному: disadvantage на твою следующую атаку. • Стиснуть зубы: 1d4 psychic damage.",
      [pick("Поверить", ownRoll("self", "disadvantage", S1)), pick("Стиснуть зубы", dmg("self", "1d4", "psychic"))]],
    ["wf-ash", 31, 36, "Пепел в глазах", "Мир сжимается до боли и серых пятен.",
      "DC 10 Constitution saving throw. Провал: Blinded до начала твоего следующего хода.", [save("self", "con", [st("self", "blinded", S0)])]],
    ["wf-far", 37, 42, "Слишком далеко", "Инерция несёт прямо под чужой удар.",
      "Выбери одно: • Подставиться: цель может сразу ударить тебя, потратив Reaction. • Отшатнуться: disadvantage на твою следующую атаку.",
      [pick("Подставиться", note("Цель может потратить Reaction на одну атаку.")), pick("Отшатнуться", ownRoll("self", "disadvantage", S1))]],
    ["wf-tear", 43, 48, "Рвётся мышца", "В плече что-то щёлкает, и пальцы немеют.",
      "Выбери одно: • Терпеть: 1d6 урона. • Беречь руку: disadvantage на все твои атаки до конца твоего следующего хода.",
      [pick("Терпеть", dmg("self", "1d6")), pick("Беречь руку", ownRoll("self", "disadvantage", S1, false))]],
    ["wf-tempo", 49, 54, "Потерянный ритм", "Бой рвётся на куски, и его пульс больше не слышен.",
      "В начале следующего раунда ты переходишь в конец initiative.", [{ do: "initBottom" }]],
    ["wf-smile", 55, 60, "Он улыбается", "Враг даже не дрогнул. Он ждал именно этого.",
      "DC 10 Wisdom saving throw. Провал: Frightened до конца твоего следующего хода, источник страха — цель.", [save("self", "wis", [st("self", "frightened", S1)])]],
    ["wf-tangle", 61, 66, "Сцепились", "Всё сплетается в один хрипящий клубок.",
      "Melee: Ты падаешь Prone. Цель бросает DC 10 Dexterity saving throw, при провале тоже Prone. Ranged: Боеприпасы рассыпаются под ноги. Твоя Speed вдвое меньше до конца твоего следующего хода.",
      [{ melee: [st("self", "prone"), save("target", "dex", [st("target", "prone")])], ranged: [speed("self", 0.5, S1)] }]],
    ["wf-stupor", 67, 72, "Ступор", "Кровь стучит в ушах громче всего остального.",
      "До начала твоего следующего хода тебе недоступны Reactions, а следующая атака по тебе получает advantage.", [noReact("self", S0), openTo("self", S0, true)]],
    ["wf-deal", 73, 78, "Сделка со смертью", "Она протягивает руку. Можно пожать, можно отвести глаза.",
      "Выбери одно: • Пожать: сразу повтори эту атаку, но все атаки по тебе получают advantage до начала твоего следующего хода. • Отвести глаза: твой ход заканчивается.",
      [pick("Пожать руку", note("Повтори бросок атаки."), openTo("self", S0)), pick("Отвести глаза", { do: "endTurn" })]],
    ["wf-dirt", 79, 84, "Лицом в грязь", "Вкус земли и железа.",
      "Ты падаешь Prone, твоя Speed 0 до конца этого хода.", [st("self", "prone"), speed("self", 0, NOW)]],
    ["wf-own", 85, 90, "Своя кровь", "Оружие возвращается к хозяину.",
      "Ты получаешь {PB}d4 урона, сопротивления не помогают.", [dmg("self", "{PB}d4")]],
    ["wf-dark", 91, 95, "Темнота по краям", "Голова встречается с камнем, и гаснет всё, кроме звона.",
      "Ты падаешь Prone. DC 10 Constitution saving throw. Провал: 2d6 урона и Poisoned до конца твоего следующего хода. Успех: половина урона.",
      [st("self", "prone"), save("self", "con", [dmg("self", "2d6"), st("self", "poisoned", S1)], [dmg("self", "2d6", null, true)])]],
    ["wf-price", 96, 99, "Чем заплатишь", "Что-то должно сломаться: сталь или тот, кто её держит.",
      "Выбери одно: • Сталь: оружие вырывает из рук. • Плоть: 1 уровень Exhaustion.",
      [pick("Сталь", { do: "dropWeapon" }), pick("Плоть", { do: "exhaustion", who: "self" })]],
    ["wf-here", 100, 100, "Она уже здесь", "Звуки гаснут. Кто-то стоит за спиной и никуда не спешит.",
      "Ты падаешь Prone, получаешь 3d6 урона и Stunned до начала твоего следующего хода.",
      [st("self", "prone"), dmg("self", "3d6"), st("self", "stunned", S0)]]
  ],

  spellCrit: [
    ["sc-brand", 1, 6, "Клеймо", "След заклинания тлеет на враге, как уголь в золе.",
      "Следующая атака по цели до конца твоего следующего хода получает advantage, кто бы ни бил.", [NEXT_ON_TARGET]],
    ["sc-hunger", 7, 12, "Голод силы", "Магия просит ещё. Она всегда просит ещё.",
      "Выбери одно: • Отдаться: advantage на твои атаки по цели до конца твоего следующего хода, но и все атаки по тебе получают advantage. • Сдержаться: 2d6 temporary Hit Points.",
      [pick("Отдаться", ownRoll("self", "advantage", S1, false, "target"), openTo("self", S1)), pick("Сдержаться", { do: "tempHp", who: "self", formula: "2d6" })]],
    ["sc-smoke", 13, 18, "Сквозь дым", "На твоём месте ещё секунду стоит силуэт из пепла.",
      "Бесплатно, на выбор: • Телепортироваться на 10 футов в видимое место. • Dodge до начала твоего следующего хода.",
      [pick("Телепорт на 10 футов", note("Передвинь свой токен.")), pick("Dodge", ...DODGE)]],
    ["sc-wrest", 19, 24, "Вырвано", "Сила разжимает чужие пальцы по одному.",
      "Оружие цели отлетает на 1d6 × 5 футов. Если вырывать нечего, цель получает disadvantage на следующую атаку.",
      [{ do: "disarm", else: [ownRoll("target", "disadvantage", T1)] }]],
    ["sc-grave", 25, 30, "Могильный холод", "Дыхание цели замерзает раньше, чем покидает губы.",
      "Speed цели вдвое меньше до конца её следующих двух ходов, и до конца следующего хода ей недоступны Reactions.",
      [speed("target", 0.5, { end: "target", n: 2 }), noReact("target", T1)]],
    ["sc-whisper", 31, 36, "Шёпот за спиной", "Он произносит имя цели. Правильно, до последней буквы.",
      "DC 10 Wisdom saving throw для цели. Провал: Frightened до конца её следующего хода.", [save("target", "wis", [st("target", "frightened", T1)])]],
    ["sc-stolen", 37, 42, "Украденный миг", "Одно мгновение этого боя теперь твоё.",
      "После этого хода ты переходишь на вершину initiative.", [{ do: "initTop" }]],
    ["sc-flash", 43, 48, "Выжженный свет", "Рассвет приходит сразу и целиком.",
      "DC 10 Constitution saving throw для цели. Провал: Blinded до конца её следующего хода. Успех: disadvantage на её следующую атаку.",
      [save("target", "con", [st("target", "blinded", T1)], [ownRoll("target", "disadvantage", T1)])]],
    ["sc-will", 49, 54, "Воля ломает тело", "Кости цели вспоминают, что они всего лишь кости.",
      "Выбери одно: • Цель падает Prone. • Speed цели 0 до конца её следующего хода. • Цель отбрасывает на 15 футов.",
      [pick("Prone", st("target", "prone")), pick("Speed 0", speed("target", 0, T1)), pick("Отбросить на 15 футов", note("Передвинь цель на 15 футов."))]],
    ["sc-throat", 55, 60, "Пепел в горле", "Вместо слова изо рта сыплется серая пыль.",
      "До конца следующего хода цели ей недоступны Verbal components и Reactions.", [remind("target", "noVerbal", T1, "icons/svg/silenced.svg"), noReact("target", T1)]],
    ["sc-warmth", 61, 66, "Чужое тепло", "Жизнь врага оседает на твоих пальцах.",
      "Ты получаешь 2d6 temporary Hit Points.", [{ do: "tempHp", who: "self", formula: "2d6" }]],
    ["sc-weave", 67, 72, "Трещина в Плетении", "Через неё сочится то, чего здесь быть не должно. Пока оно слушается.",
      "Выбери одно: • Отдать: союзник в 30 футах получает advantage на следующую атаку или saving throw. • Укрыться: +2 AC до начала твоего следующего хода.",
      [pick("Отдать союзнику", note("Назови союзника: advantage на следующую атаку или saving throw.")), pick("Укрыться", ac("self", 2, S0))]],
    ["sc-ember", 73, 78, "Горит изнутри", "Под кожей цели проступает свет.",
      "Цель сразу получает ещё {PB}d6 урона, сопротивления не помогают.", [dmg("target", "{PB}d6")]],
    ["sc-fork", 79, 84, "Что забрать", "Цель открыта, как книга. Одну страницу можно вырвать.",
      "Выбери одно: • Плоть: ещё один набор костей урона (кнопка ниже). • Разум: disadvantage на все атаки цели до конца её следующего хода. • Опору: Prone, и Speed 0 до конца её следующего хода.",
      [pick("Плоть", note("Брось дополнительные кости урона.")), pick("Разум", ownRoll("target", "disadvantage", T1, false)), pick("Опору", ...PINNED)], "Плоть"],
    ["sc-tide", 85, 90, "Прилив", "Сила идёт горлом, и её уже не остановить.",
      "Брось ещё один набор костей урона.", [], true],
    ["sc-hollow", 91, 95, "Выпотрошенная душа", "Тело стоит. Внутри уже почти никого.",
      "Брось ещё один набор костей урона. Цель получает 1 уровень Exhaustion.", [{ do: "exhaustion", who: "target" }], true],
    ["sc-mark", 96, 99, "Незаживающее", "Магия уходит. След остаётся.",
      "Брось ещё один набор костей урона. Шрам останется навсегда, увечья не будет. Выбери одно: • Глаза: Blinded до конца следующего хода цели. • Голос: Verbal components недоступны до конца её следующего хода. • Ноги: Speed вдвое меньше до конца боя.",
      [pick("Глаза", st("target", "blinded", T1)), pick("Голос", remind("target", "noVerbal", T1, "icons/svg/silenced.svg")), pick("Ноги", speed("target", 0.5, { combat: true }))], true],
    ["sc-god", 100, 100, "Миг божества", "На один удар сердца мир спрашивает у тебя разрешения.",
      "Брось ещё один набор костей урона. Цель Stunned до конца её следующего хода и получает 1 уровень Exhaustion.",
      [st("target", "stunned", T1), { do: "exhaustion", who: "target" }], true]
  ],

  spellFumble: [
    ["sf-echo", 1, 6, "Эхо", "Заклинание гаснет, а враг уже смотрит прямо на тебя.",
      "Следующая атака цели по тебе до конца её следующего хода получает advantage.", [NEXT_ON_ME]],
    ["sf-toll", 7, 12, "Магия берёт плату", "Она не спрашивает, можно ли. Она спрашивает, чем.",
      "Выбери одно: • Кровью: 1d6 necrotic damage. • Силой: disadvantage на твои атаки заклинаниями до конца твоего следующего хода.",
      [pick("Кровью", dmg("self", "1d6", "necrotic")), pick("Силой", { do: "roll", who: "self", mode: "disadvantage", vs: null, spellOnly: true, until: S1 })]],
    ["sf-smoke", 13, 18, "Чёрный дым", "Он пахнет горелым волосом и не спешит рассеиваться.",
      "5 футов вокруг тебя heavily obscured до начала твоего следующего хода. Уйти из облака можно, взять его с собой нельзя.", [remind("self", "smoke", S0, "icons/svg/daze.svg")]],
    ["sf-spasm", 19, 24, "Судорога", "Пальцы сводит так, что хрустят суставы.",
      "Выбери одно: • Переждать: Somatic components недоступны до конца твоего следующего хода. • Вправить: 1d6 урона.",
      [pick("Переждать", remind("self", "noSomatic", S1, "icons/svg/net.svg")), pick("Вправить", dmg("self", "1d6"))]],
    ["sf-tongue", 25, 30, "Полный рот крови", "Последний слог откушен вместе с языком. Почти.",
      "DC 10 Constitution saving throw. Провал: Verbal components недоступны до конца твоего следующего хода.",
      [save("self", "con", [remind("self", "noVerbal", S1, "icons/svg/silenced.svg")])]],
    ["sf-voice", 31, 36, "Голос в голове", "Он не твой. Он говорит разумные вещи.",
      "Выбери одно: • Прислушаться: disadvantage на твою следующую атаку. • Заглушить: 1d4 psychic damage.",
      [pick("Прислушаться", ownRoll("self", "disadvantage", S1)), pick("Заглушить", dmg("self", "1d4", "psychic"))]],
    ["sf-flash", 37, 42, "Обожжённые глаза", "Вспышка уходит не вперёд, а назад.",
      "DC 10 Constitution saving throw. Провал: Blinded до начала твоего следующего хода.", [save("self", "con", [st("self", "blinded", S0)])]],
    ["sf-gap", 43, 48, "Провал во времени", "Кто-то прожил эти секунды вместо тебя.",
      "В начале следующего раунда ты переходишь в конец initiative.", [{ do: "initBottom" }]],
    ["sf-stare", 49, 54, "То, что смотрит в ответ", "По ту сторону заклинания кто-то есть. Теперь он знает, где ты.",
      "DC 10 Wisdom saving throw. Провал: Frightened до конца твоего следующего хода, источник страха — цель.", [save("self", "wis", [st("self", "frightened", S1)])]],
    ["sf-recoil", 55, 60, "Отдача", "Сила уходит в землю через твоё тело.",
      "Тебя отбрасывает на 10 футов от цели (передвинь токен), и ты падаешь Prone.", [st("self", "prone")]],
    ["sf-deal", 61, 66, "Второй шанс", "Цена названа. Торговаться не с кем.",
      "Выбери одно: • Заплатить: 2d6 necrotic damage, и сразу повтори эту атаку. • Отказаться: твой ход заканчивается.",
      [pick("Заплатить", dmg("self", "2d6", "necrotic"), note("Повтори бросок атаки.")), pick("Отказаться", { do: "endTurn" })]],
    ["sf-leak", 67, 72, "Утечка", "Защита гаснет, как свечи в пустом храме.",
      "−2 AC до начала твоего следующего хода.", [ac("self", -2, S0)]],
    ["sf-stray", 73, 78, "Сбившийся заряд", "Заклинание выбирает другую цель. Знакомую.",
      "Ближайший к цели твой союзник (не дальше 10 футов от неё) бросает DC 10 Dexterity saving throw. При провале он получает 1d6 force damage. Рядом никого: заряд уходит в темноту.", []],
    ["sf-ash", 79, 84, "Пепел на губах", "Вкус такой, будто что-то умерло внутри.",
      "DC 10 Constitution saving throw. Провал: Poisoned до конца твоего следующего хода.", [save("self", "con", [st("self", "poisoned", S1)])]],
    ["sf-burn", 85, 90, "Горишь", "Огонь не разбирает, кто его позвал.",
      "Ты получаешь {PB}d4 fire damage.", [dmg("self", "{PB}d4", "fire")]],
    ["sf-blast", 91, 95, "Взрыв в ладонях", "Сначала свет. Потом тишина. Потом боль.",
      "Ты падаешь Prone. DC 10 Constitution saving throw. Провал: 2d6 force damage и Deafened до конца твоего следующего хода. Успех: половина урона.",
      [st("self", "prone"), save("self", "con", [dmg("self", "2d6", "force"), st("self", "deafened", S1)], [dmg("self", "2d6", "force", true)])]],
    ["sf-void", 96, 99, "Пустота внутри", "Магия уходит и забирает с собой что-то ещё.",
      "Выбери одно: • Силы: 1 уровень Exhaustion. • Память о заклинании: потеряй одну свою самую низкую свободную spell slot.",
      [pick("Силы", { do: "exhaustion", who: "self" }), pick("Память", note("Вычеркни одну самую низкую свободную spell slot."))]],
    ["sf-noticed", 100, 100, "Оно тебя заметило", "Очень далеко что-то огромное поворачивает голову.",
      "Ты падаешь Prone, получаешь 3d6 psychic damage и Stunned до начала твоего следующего хода.",
      [st("self", "prone"), dmg("self", "3d6", "psychic"), st("self", "stunned", S0)]]
  ]
};

export const BUILTIN_NAMES = {
  weaponCrit: "Пепел и кровь: крит оружием", weaponFumble: "Пепел и кровь: провал оружием",
  spellCrit: "Пепел и кровь: крит заклинанием", spellFumble: "Пепел и кровь: провал заклинанием"
};

const BY_ID = new Map(Object.values(BUILTIN).flat().map(r => [r[0], r]));

/** Rows ready for a RollTable. */
export const builtinRows = key => BUILTIN[key].map(([fx, lo, hi, title, flavour, effect]) => ({
  range: [lo, hi], description: `${title}. ${flavour}`, effect, fx
}));
export const builtinActions = fx => BY_ID.get(fx)?.[6] ?? null;
export const builtinExtraDice = fx => BY_ID.get(fx)?.[7] ?? false;
