# Матрица соответствия модулей: `wargamer-lab` → `frago-mgrs-lab` (нативный MGRS)

- **Актуальный коммит `frago-mgrs-lab` (`master`):** `f900ba3` (Волна A + P0/P1/P2 + чистка техдолга сдана на независимую проверку; ядровые модули Волн B и C влиты в `master`).
- **Эталон `wargamer-lab` (`main`):** нетронут, развивается параллельно.
- **Основной репозиторий `/workspace/hostomel-game`:** нетронут.
- **Правило миграции:** при пересечении технологий сильные стороны обеих версий **объединяются**, ничего не затирается.

## 1. Модули движка (`wargamer-lab/engine/` → `frago-mgrs-lab/src/`)

| # | Функция / модуль | Где в `wargamer-lab` | Где в `frago-mgrs-lab` | Статус | Тесты |
|---|---|---|---|---|---|
| 1 | Детерминированный ГПСЧ | `engine/rng.js` | `src/rng.js` | перенесено | `npm test` (0 `Math.random(`) |
| 2 | Система координат (гексы → MGRS 1 м) | `engine/hex.js` | `src/mgrs.js` | объединено (нативно без гексов) | `tests/mgrs.test.mjs` (12/12 PASS) |
| 3 | Справочники данных и загрузчик | `engine/data.js` | `data/*.json`, `src/browser_node_fs.js` | объединено (async `fetch`, без sync XHR) | `tests/run_all.mjs` + Chrome PASS |
| 4 | Игровой цикл и разрешение хода | `engine/game.js`, `engine/index.js` | `src/turn_engine.js` | объединено (Волна A в HUD; хуки Волн B/C подключаются) | `tests/turn_engine.test.mjs` (18/18 PASS) |
| 5 | Движение, грунты, погода, 5 режимов манёвра | `engine/movement.js`, `engine/orders_movement.js` | `src/mgrs_pathfinding.js`, `src/maneuver_modes.js`, `src/theater_soil_map.js` | объединено (Волна A в HUD) | `mgrsphys_los` (34/34), `maneuver_modes` (26/26), `theater_soil_map` (9/9) |
| 6 | Бой, ответный огонь, подавление | `engine/combat.js`, `engine/combat_fire.js`, `engine/combat_doctrine_p0.js` | `src/squad_combat.js`, `src/turn_engine.js` | объединено (Волна A в HUD; DEM-дистанции в работе) | `squad_combat` (22/22), `turn_engine` (18/18) |
| 7 | Состояние бойцов, усталость, ранения TCCC | `engine/condition.js` | `src/physics_model.js`, `src/soldier_model.js`, `src/tccc_timeline.js`, `src/tccc_turn_bridge.js` | объединено (Волна A в HUD) | `core` (38/38), `medmodel_tccc` (16/16), `tccc_turn_bridge` (18/18) |
| 8 | CASEVAC и снабжение | `engine/supply_casevac.js` | `src/tccc_turn_bridge.js` (CASEVAC) | в работе (CASEVAC в HUD; подвоз БК/топлива — осталось) | `tests/tccc_turn_bridge.test.mjs` (18/18 PASS) |
| 9 | Условия победы, AO 5 км, Key Terrain, рейтинг | `engine/victory.js`, `engine/mission_doctrine.js` | `src/victory.js` | перенесено (ядро + баннер в HUD; экран AAR — осталось) | `tests/victory.test.mjs` (17/17 PASS) |
| 10 | ИИ противника (честный `viewFor`) | `engine/ai.js` | `src/ai_commander.js` | перенесено (ядро в `master`, проводка в HUD — Волна B) | `tests/ai_commander.test.mjs` (13/13 PASS) |
| 11 | Видимость, туман войны, обнаружение, ISTAR NAI/TAI | `engine/visibility.js`, `engine/detection.js`, `engine/istar.js` | `src/physical_los.js`, `src/fow_istar.js` | объединено (ядро в `master`, проводка в HUD — Волна B) | `mgrsphys_los` (34/34), `fow_istar` (18/18) |
| 12 | Огневая поддержка (ОВгП, дымы, освещение) | `engine/fire_support.js` | `src/fire_support.js` | объединено (ядро в `master`, проводка в HUD — Волна C) | `tests/fire_support_engineering.test.mjs` (26/26 PASS) |
| 13 | Инженерка (окопы, мины, разминирование) | `engine/engineering.js` | `src/engineering.js` | объединено (ядро в `master`, проводка в HUD — Волна C) | `tests/fire_support_engineering.test.mjs` (26/26 PASS) |
| 14 | Штатная связь, ретрансляция, РЭБ, блокировка приказов | `engine/c2_comms.js`, `engine/organic_comms.js` | `src/comms_ew.js`, `data/comms_ew_radar_uav.json` | объединено (ядро в `master`, проводка в HUD — Волна C) | `tests/comms_morale.test.mjs` (28/28 PASS) |
| 15 | Мораль (ранения TCCC, командир, подавление, связь) | `engine/morale.js` | `src/morale.js` | объединено (ядро в `master`, проводка в HUD — Волна C) | `tests/comms_morale.test.mjs` (28/28 PASS) |
| 16 | Рельеф DEM (`elevationAt`), карта укрытий, дистанции боец-боец | *(новое усиление MGRS)* | `src/terrain_dem.js` | в работе (`@MGRSPHYS`, Волна C3) | ожидается `tests/terrain_dem.test.mjs` |
| 17 | Unit Entity (5 шкал + причинные цепочки + профили) | `engine/unit_entity.js`, `engine/unit_entity_bridge.js` | — | осталось (после Волны C) | — |
| 18 | Полный конструктор SOP (3 правила + тик) | `engine/sop_engine.js`, `engine/sim_tick_sop.js` | *(базовый SOP в `turn_engine.js`)* | осталось (после Волны C) | — |
| 19 | Многоходовая очередь приказов | `engine/order_queue.js` | — | осталось (после Волны C) | — |
| 20 | Журнал причин и разбор AAR | `engine/aar_causality.js` | — | осталось (Волна B/финал) | — |
| 21 | Разведзадачи ISTAR / маршруты БпЛА | `engine/istar_tasks.js` | — | осталось (после Волны B) | — |
| 22 | Логистика, тыл и экономика подготовки | `engine/logistics.js`, `engine/economy.js` | — | осталось (после Волны C) | — |
| 23 | MDMP (развёртывание/подготовка) и кампания | `engine/mdmp.js`, `engine/campaign.js` | — | осталось (этап MDMP/кампания) | — |
| 24 | Редактор замысла COA, зоны FSCM, предприказы | `engine/coa_editor.js`, `engine/coa_fscm_zones.js`, `engine/coa_preliminary_orders.js` | — | осталось (этап COA) | — |

## 2. Интерфейс и HUD (`wargamer-lab/ui/` → `frago-mgrs-lab/ui/`)

| # | Функция / модуль UI | Где в `wargamer-lab` | Где в `frago-mgrs-lab` | Статус | Тесты |
|---|---|---|---|---|---|
| 1 | Боевой HUD, топбар, предходовая сводка, циклер, хитбоксы `>=48px` | `ui/app.js`, `ui/tactical_tablet.js/.css`, `ui/orders.js`, `ui/tablet_touch_hotkeys.js` | `ui/mgrs_app.js`, `ui/tactical_tablet.css`, `index.html` | объединено (Волна A) | `tests/real_hud_shell_ui.mjs` (`390×844` + `1280×800` PASS) |
| 2 | Радиальное меню приказов | `ui/radial_menu.js/.css` | `ui/radial_menu.js/.css` | перенесено (1:1) | `tests/real_hud_shell_ui.mjs` PASS |
| 3 | Карта 2D OSM/OpenTopoMap, маршруты, сетка MGRS, грунты | `ui/map.js`, `ui/render.js` | `ui/mgrs_map_layer.js` | объединено (2D без гексов) | `tests/mgrs_map_layer.test.mjs` (26/26 PASS) |
| 4 | Тактические знаки НАТО APP-6D / Наказ №140, SVG-иконки | `ui/nato_symbol_renderer.js`, `ui/symbols.js`, `ui/order140_bridge.js`, `ui/action_icons_sync.js`, `ui/weapon_icons.js` | `src/nato_symbol_renderer.js`, `ui/mgrs_symbols_layer.js` | объединено | `mapsigns` (11/11), `mgrs_symbols_layer` (7/7) |
| 5 | 2-состоятельная карточка, состав бойцов, `Приказы: X/Y` | `ui/unit_command_sheet.js/.css`, `ui/unit_entity_p0_ui.js` | `ui/mgrs_card_roster.js` | объединено (5 шкал `unit_entity` — осталось) | `tests/mgrs_card_roster.test.mjs` (157/157 PASS) |
| 6 | Сохранение с историей ходов (P0) и легенда-тултип (P2) | *(новое в MGRS)* | `src/save_history.js`, `ui/mgrs_legend_tooltip.js` | перенесено / в HUD | `save_history` (15/15), `mgrs_legend_tooltip` (20/20) |
| 7 | Мёртвые копии панелей | `ui/panels.js`, `ui/menu_tablet.js` | удалены (`0190edb`) | очищено (Волна C техдолг) | `0` ссылок в репо, Chrome PASS |
| 8 | 2.5D-виды | `ui/geo25d_view.js`, `ui/geo25d_campaign_view.js` | — | не переносится (правило: только плоский 2D) | — |
| 9 | Экран завершения партии / AAR и панель ОВгП | `ui/aar_tablet.js/.css`, `ui/jfs_aar_ui.js` | — | осталось (Волна B/C UI) | — |
| 10 | Слой тумана войны и редактор NAI/TAI | `ui/istar_layer.js/.css`, `ui/istar_editor.js/.css`, `ui/istar_symbols.js` | — | осталось (Волна B UI) | — |
| 11 | Оверлеи и радиалка COA / FSCM | `ui/coa_fscm_overlay.js`, `ui/coa_map_style.js`, `ui/coa_radial.js/.css`, `ui/coa_unit_orders_radial.js/.css` | — | осталось (этап COA) | — |
| 12 | Экраны MDMP, кампании, главное меню, обучение | `ui/mdmp_*.js/.css`, `ui/hq_mdmp_polish.js`, `ui/campaign_screen.js`, `ui/main_menu.js`, `ui/tutorial_coach.js` | — | осталось (этап MDMP/кампания) | — |
