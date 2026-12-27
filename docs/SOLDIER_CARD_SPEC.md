# Карточка бойца — спецификация (экспериментальная лаборатория MGRS)

Репозиторий: `/workspace/frago-mgrs-lab`. Это изолированный эксперимент. Он не подключён к основной игре (`/workspace/hostomel-game`) и не меняет лабораторию (`/workspace/wargamer-lab`). Словари состояний взяты из лаборатории только чтением.

## 1. Личность (только текст, без портретов)

| Поле | Смысл |
|---|---|
| `id` | Уникальный идентификатор бойца |
| `surname` | Фамилия |
| `firstName` | Имя |
| `patronymic` | Отчество |
| `fullName` | ФИО: «Фамилия Имя Отчество» |
| `shortName` | «Фамилия И. О.» |
| `callsign` | Позывной, уникальный во взводе |
| `age` | Возраст, целое число, диапазон зависит от должности |
| `side` | `zsu` или `rf` |
| `billetId`, `billetTitleRu` | Должность |
| `rankId`, `rankTitleRu`, `rankCode` | Звание по должности |

Портретов, аватаров и фотографий нет: боец описывается только текстом.

Возрастные диапазоны (допущение, `data/ranks_roles.json` → `ageRange`):

| Должность | Возраст |
|---|---|
| Стрелок, пулемётчик, гранатомётчик, помощник гранатомётчика | 19–38 |
| Старший стрелок, снайпер, водитель-механик, наводчик-оператор, расчёты ПТРК/ПЗРК/миномёта | 19/20–40 |
| Командир отделения | 23–42 |
| Боевой медик взвода / санинструктор | 21–42 |
| Командир взвода | 23–36 |
| Заместитель командира взвода / главный сержант взвода | 26–45 |

ФИО и позывные уникальны в пределах взвода. Вся генерация идёт через детерминированный `rng` (mulberry32, тот же алгоритм, что в лаборатории): одинаковый `seed` даёт байт-в-байт одинаковый снимок.

## 2. Звание по должности

`data/ranks_roles.json` задаёт для каждой должности допустимые звания и звание по умолчанию отдельно для ЗСУ и ВС РФ. `validateBilletRank(side, billetId, rankId)` отклоняет несоответствие; `createSoldier` с недопустимым `rankId` бросает ошибку.

Примеры (ЗСУ): командир взвода — лейтенант / старший лейтенант; главный сержант взвода — главный сержант / старший сержант; командир отделения — младший сержант / сержант; боевой медик взвода — старший солдат / младший сержант; стрелок — солдат / старший солдат. Для ВС РФ рядовой состав — рядовой / ефрейтор, заместитель командира взвода — старшина / старший сержант.

## 3. Характеристики и статусы

`attributes`: `physicalStamina`, `marksmanship`, `composure`, `fieldcraft`, `medicalSkill` (у медика выше), шкала 0–100.

`statuses` согласованы с лабораторией:

- шкалы состояния из `engine/condition.js` (`CONDITION_SCALES`): `fatigue`, `sleepDeprivation`, `cold`, `dehydration`, `hunger` — 0–100, больше = хуже;
- `stress`, `morale` — как `human` в `engine/unit_entity.js`, 0–100;
- `suppression` — 0–100; `moraleState`: `steady`, `suppressed`, `withdrawing`, `incapable` (`engine/morale.js`);
- `consciousness`: `conscious`, `confused`, `unconscious` (плюс `dead` после гибели).

## 4. Ранения

Шкала тяжести `severity` / `woundLevel`: `none` (здоров), `light` (лёгкое), `moderate` (среднее), `severe` (тяжёлое). Значение `critical` принимается как синоним `severe`.

Каждое ранение `statuses.wounds[]`:

| Поле | Смысл |
|---|---|
| `id` | Идентификатор ранения, детерминированный (`<soldierId>_w<n>`) |
| `severity`, `woundLevel` | `light` / `moderate` / `severe` |
| `location`, `woundType` | Локализация и тип |
| `bleeding` | `none`, `minor`, `massive`, `controlled` |
| `tourniquetApplied`, `stabilized` | Жгут, стабилизация |
| `tensionPneumothorax` | Напряжённый пневмоторакс |
| `ifakApplied` | К этому ранению уже применяли IFAK |
| `clsApplied` | К этому ранению уже применяли CLS bag |
| `outcome` | `died`, `assist`, `no_assist`, `stabilized_incapacitated` |

Сводные поля карточки:

- `woundLevel` — худшее из ранений, либо `none`;
- `aidReceived` (boolean) — получал ли боец помощь;
- `aidSources`: `"none"`, `["ifak"]`, `["cls_bag"]` или `["ifak", "cls_bag"]`; синхронизируется с `ifakApplied` / `clsApplied` на ранениях;
- `casualtyStatus`: `healthy`, `wounded_light`, `wounded_assisting`, `wounded_moderate`, `wounded_incapacitated`, `dead`;
- `combatEffectiveness` 0–1, `canAssistSquad`, `evacRequired`;
- `survivalProbability`, `deteriorationRatePerHour`, `evacuationWindowMin`, `assistDurationMin`.

## 5. IFAK и CLS bag

**IFAK** (`equipment.ifak`) — личная аптечка каждого бойца: 2 жгута CAT Gen 7, гемостатический бинт, компрессионный бандаж, 2 окклюзионные наклейки, NPA, перчатки, ножницы, маркер; около 680 г.

**CLS bag** (`equipment.clsBag`) — командный (групповой) ресурс боевого медика взвода: дополнительные жгуты, гемостатики, давящие повязки, наклейки, иглы декомпрессии 14G, набор для дыхательных путей, гипотермические покрывала, шина SAM, инфузионный/TXA набор, носилки; около 4,45 кг. Выдаётся только должности `platoon_medic`, у остальных `clsBag: null`. В сумке `chargesRemaining: 2`, `maxCharges: 2`: два полноценных применения по бойцам группы, затем сумка истощена (`cls_bag_depleted`) до пополнения (`resupplyClsBag`).

Правила:

1. И IFAK, и CLS bag расходуемые. Ни один из них **никогда не лечит бойца до здорового состояния**.
2. **Одно применение IFAK на одно конкретное ранение** (`wound.id`), независимо от тяжести. Повторная попытка по тому же ранению возвращает `{ ok: false, reason: "already_treated_with_ifak" }` без расхода аптечки. Повторно IFAK можно применить только к новому ранению с `ifakApplied === false`.
3. **CLS bag — максимум один раз на конкретное ранение** (`clsApplied === false`), в том числе поверх первичной помощи IFAK. Повтор возвращает `already_treated_with_cls` без расхода заряда.
4. Эффект чисто вероятностный, разыгрывается только детерминированным `rng`; гарантий нет.
   - **Тяжёлое (`severe`)**: IFAK повышает вероятность не умереть (без помощи 0,45; IFAK 0,68), замедляет ухудшение и удлиняет окно до эвакуации. При неудачном броске боец гибнет. При успехе он остаётся `wounded_incapacitated`: `combatEffectiveness: 0`, `canAssistSquad: false`, `evacRequired: true`.
   - **Среднее (`moderate`)**: IFAK/CLS стабилизируют и снижают риск гибели и ухудшения, но боец не возвращается в полноценный строй (`combatEffectiveness` не выше 0,4, `canAssistSquad: false`, `evacRequired: true`).
   - **Лёгкое (`light`)**: IFAK даёт шанс (0,6), что боец ограниченное время частично помогает группе: `canAssistSquad: true`, `combatEffectiveness` 0,35–0,60, `assistDurationMin` 20–45. При неудачном броске он остаётся легкораненым без помощи группе. В любом случае он не здоров и `evacRequired: true`.
   - **CLS bag медика**: заметно выше шансы выживания и стабилизации (тяжёлое: 0,84 само по себе, 0,92 после IFAK), дольше окно до эвакуации (тяжёлое: 120–180 мин против 60 мин с IFAK), декомпрессия, противошоковые меры и гипотермия. Но тоже вероятностно: тяжёлый раненый стабилизируется и доживает до эвакуации, а не «вылечивается в строй».
5. Если предыдущая помощь уже спасла ранение, повторный бросок при следующей помощи условный (`p_new / p_prev`), поэтому дополнительная помощь никогда не снижает выживание.

Вероятности лежат в `data/medical_gear.json` → `outcomes` и являются игровыми допущениями.

`applyTcccTreatment({ medicOrSelf, patient, actionId, woundId, rng })` возвращает результат с `ok`, `reason` при отказе, списком израсходованных предметов, бросками и сводкой состояния пациента. После расхода пересчитывается переносимая масса.

## 6. Снаряжение и масса

`equipment`: `primaryWeapon` (оружие в руках), `secondaryWeapon`, `armor`, `radio` (у командиров), `extraAmmoKg`, `water.liters`, `rations.kg`, `otherGearKg`, `ifak`, `clsBag`.

`physics.mass`: `bodyMassKg + gearMassKg + weaponAmmoMassKg + medicalMassKg + waterFoodMassKg = totalMassKg`; `carriedLoadKg = totalMassKg − bodyMassKg`. Медицинская масса включает IFAK и, у медика, CLS bag.

## 7. Положение и физика

`physics.pose`: `utm { zone, hemisphere, eastingM, northingM }`, `elevationM`, `mgrs` (1 м), `lat`, `lon`, `headingDeg`, `velocityMps`. Поза (`prone`, `kneeling`, `standing`, `mounted`, `dug_in`) задаёт `silhouette.exposedHeightM` и `frontalAreaM2`. Скорость зависит от позы, груза, усталости/обезвоживания/холода/голода/недосыпа, ранения, поверхности и уклона.

## 8. Тактический знак бойца

Вместо портрета или имени на карте и в списках боец обозначается знаком оружия в руках: `mapSymbol` строится из `equipment.primaryWeapon.weaponId` и пересчитывается `setPrimaryWeapon` при смене оружия.

`mapSymbol`: `standard: "NATO_APP6_T40"`, `weaponId`, `weaponClass`, `symbolKey`, `symbolId`, `sidcEquipment`, `geometrySpec`, `labelRu`, `legacyWeaponIcon`.

| Оружие | `symbolKey` |
|---|---|
| Автомат / штурмовая винтовка | `rifle` |
| Пулемёт (ручной, единый, крупнокалиберный) | `mg` |
| РПГ / ручной противотанковый гранатомёт | `rpg` |
| Гранатомёт | `gl` |
| Снайперская винтовка | `sniper` |
| ПТРК | `atgm` |
| ПЗРК | `manpads` |
| Миномёт | `mortar` |

Техника и тяжёлое вооружение в физмодели получают знаки вида: БМП (`ifv`), БТР (`apc`), танк (`mbt`), гаубица/пушка (`howitzer`, `gun`), с теми же полями `standard`, `symbolId`, `sidcEquipment`, `geometrySpec`, `labelRu`. Справочник: `data/nato_weapon_symbols.json`.

Примечание: пользователь назвал систему «Наказ №40»; в лаборатории основой знаков служит приказ № 140 от 11.09.2020, построенный на NATO APP-6. Поле `standard` хранит запрошенное значение `NATO_APP6_T40`. Коды `sidcEquipment` — условные и требуют сверки с APP-6D.
