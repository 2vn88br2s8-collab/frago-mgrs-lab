# Матрица соответствия модулей: `wargamer-lab` → `frago-mgrs-lab` (нативный MGRS)

- **Текущий статус `frago-mgrs-lab` (`master`):** Волна A (включая правки 1-го цикла независимой проверки: мобильный тач-гард радиалки, единый `maneuver_modes`, дедупликация тика TCCC, `UTM` без `NaN`, `#radialPromptPill` без перекрытия) + все модули ядра Волн B, C и Пакетов паритета 1–3 (100% покрытие движка `wargamer-lab/engine/` нативно под MGRS) влиты в локальный `master`.
- **Эталон `wargamer-lab` (`main`):** нетронут, развивается параллельно.
- **Основной репозиторий `/workspace/hostomel-game`:** нетронут.
- **Правило миграции:** при пересечении технологий сильные стороны обеих версий **объединяются**, ничего не затирается.

## 1. Модули движка (`wargamer-lab/engine/` → `frago-mgrs-lab/src/`)

| # | Функция / модуль | Где в `wargamer-lab` | Где в `frago-mgrs-lab` | Статус | Тесты |
|---|---|---|---|---|---|
| 1 | Детерминированный ГПСЧ | `engine/rng.js` | `src/rng.js` | перенесено | `npm test` (0 `Math.random(`) |
| 2 | Система координат (гексы → MGRS 1 м) | `engine/hex.js` | `src/mgrs.js` | объединено (нативно без гексов) | `tests/mgrs.test.mjs` (12/12 PASS) |
| 3 | Справочники данных и загрузчик | `engine/data.js` | `data/*.json`, `src/browser_node_fs.js` | объединено (async `fetch`, без sync XHR) | `tests/run_all.mjs` + Chrome PASS |
| 4 | Игровой цикл и разрешение хода | `engine/game.js`, `engine/index.js` | `src/turn_engine.js` | объединено (Волна A в HUD + единый `maneuver_modes` и TCCC; интеграция B/C — следующий этап) | `tests/turn_engine.test.mjs` (20/20 PASS) |
| 5 | Движение, грунты, погода, 5 режимов манёвра | `engine/movement.js`, `engine/orders_movement.js` | `src/mgrs_pathfinding.js`, `src/maneuver_modes.js`, `src/theater_soil_map.js` | объединено (Волна A в HUD; посегментный расчёт и застревание в работе) | `mgrsphys_los` (34/34), `maneuver_modes` (26/26), `theater_soil_map` (9/9) |
| 6 | Застревание техники и посегментное движение по грунтам/погоде (без усреднения маршрута и кэша между ходами) | *(новое требование)* | `src/maneuver_modes.js` | перенесено (в `master`, 14-ходовой тест со сменой погоды и застревание) | `tests/maneuver_modes.test.mjs` (37/37 PASS) |
| 7 | Бой, ответный огонь, подавление | `engine/combat.js`, `engine/combat_fire.js`, `engine/combat_doctrine_p0.js` | `src/squad_combat.js`, `src/turn_engine.js` | объединено (Волна A в HUD; DEM-дистанции готовы в `src/terrain_dem.js`) | `squad_combat` (22/22), `turn_engine` (20/20) |
| 8 | Состояние бойцов, усталость, ранения TCCC | `engine/condition.js` | `src/physics_model.js`, `src/soldier_model.js`, `src/tccc_timeline.js`, `src/tccc_turn_bridge.js` | объединено (Волна A в HUD; тик TCCC строго 1× за ход) | `core` (38/38), `medmodel_tccc` (16/16), `tccc_turn_bridge` (18/18) |
| 9 | CASEVAC и снабжение | `engine/supply_casevac.js` | `src/tccc_turn_bridge.js`, `src/logistics_economy.js` | объединено (CASEVAC в HUD; ядро подвоза БК/топлива/IFAK/CLS в `master`, проводка в HUD — Волна C) | `tccc_turn_bridge` (18/18), `istar_logistics` (16/16) |
| 10 | Условия победы, AO 5 км, Key Terrain, рейтинг | `engine/victory.js`, `engine/mission_doctrine.js` | `src/victory.js` | перенесено (ядро + баннер в HUD; экран AAR — Волна B/C UI) | `tests/victory.test.mjs` (17/17 PASS) |
| 11 | ИИ противника (честный `viewFor`) | `engine/ai.js` | `src/ai_commander.js` | перенесено (ядро в `master`, проводка в `turn_engine` и HUD — Волна B) | `tests/ai_commander.test.mjs` (13/13 PASS) |
| 12 | Видимость, туман войны, обнаружение, ISTAR NAI/TAI | `engine/visibility.js`, `engine/detection.js`, `engine/istar.js` | `src/physical_los.js`, `src/fow_istar.js` | объединено (ядро в `master`, проводка в HUD — Волна B) | `mgrsphys_los` (34/34), `fow_istar` (18/18) |
| 13 | Огневая поддержка (ОВгП, дымы, освещение) | `engine/fire_support.js` | `src/fire_support.js` | объединено (ядро в `master`, проводка в HUD — Волна C) | `tests/fire_support_engineering.test.mjs` (26/26 PASS) |
| 14 | Инженерка (окопы, мины, разминирование) | `engine/engineering.js` | `src/engineering.js` | объединено (ядро в `master`, проводка в HUD — Волна C) | `tests/fire_support_engineering.test.mjs` (26/26 PASS) |
| 15 | Штатная связь, ретрансляция, РЭБ, погодное ослабление по диапазонам (VHF/UHF/HF/SATCOM), рации РФ (`arahis_rf`, `tyt_dmr_rf`), блокировка приказов | `engine/c2_comms.js`, `engine/organic_comms.js` | `src/comms_ew.js`, `data/comms_ew_radar_uav.json` | объединено (ядро в `master`, проводка в HUD — Волна C) | `tests/comms_morale.test.mjs` (37/37 PASS) |
| 16 | Мораль (ранения TCCC, командир, подавление, связь) | `engine/morale.js` | `src/morale.js` | объединено (ядро в `master`, проводка в HUD — Волна C) | `tests/comms_morale.test.mjs` (28/28 PASS) |
| 17 | Рельеф DEM (`elevationAt`), карта укрытий, дистанции боец-боец | *(новое усиление MGRS)* | `src/terrain_dem.js` | перенесено (ядро в `master`, проводка в `turn_engine` — Волна C) | `tests/terrain_dem.test.mjs` (15/15 PASS) |
| 18 | Unit Entity (5 шкал + причинные цепочки + профили) | `engine/unit_entity.js`, `engine/unit_entity_bridge.js` | `src/unit_entity.js` | объединено (ядро в `master`, проводка в карточку — Волна C UI) | `tests/unit_entity_sop.test.mjs` (27/27 PASS) |
| 19 | Полный конструктор SOP (3 правила + тик) | `engine/sop_engine.js`, `engine/sim_tick_sop.js` | `src/sop_engine.js` | перенесено (ядро в `master`, проводка в `turn_engine` — Волна C) | `tests/unit_entity_sop.test.mjs` (27/27 PASS) |
| 20 | Многоходовая очередь приказов | `engine/order_queue.js` | `src/order_queue.js` | перенесено (ядро в `master`, проводка в `turn_engine` — Волна C) | `tests/unit_entity_sop.test.mjs` (27/27 PASS) |
| 21 | Журнал причин и разбор AAR | `engine/aar_causality.js` | `src/aar_causality.js` | объединено (ядро в `master`, экран AAR — Волна B/C UI) | `tests/aar_coa_mdmp.test.mjs` (15/15 PASS) |
| 22 | Разведзадачи ISTAR / маршруты БпЛА | `engine/istar_tasks.js` | `src/istar_tasks.js` | объединено (ядро в `master`, проводка в HUD — Волна B/C UI) | `tests/istar_logistics.test.mjs` (16/16 PASS) |
| 23 | Логистика, тыл и экономика подготовки | `engine/logistics.js`, `engine/economy.js` | `src/logistics_economy.js` | объединено (ядро в `master`, проводка в HUD — Волна C UI) | `tests/istar_logistics.test.mjs` (16/16 PASS) |
| 24 | MDMP (развёртывание/подготовка) и кампания | `engine/mdmp.js`, `engine/campaign.js` | `src/mdmp_campaign.js` | объединено (ядро в `master`, экраны — этап MDMP/кампания UI) | `tests/aar_coa_mdmp.test.mjs` (15/15 PASS) |
| 25 | Редактор замысла COA, зоны FSCM, предприказы | `engine/coa_editor.js`, `engine/coa_fscm_zones.js`, `engine/coa_preliminary_orders.js` | `src/coa_fscm.js` | перенесено (ядро в `master`, оверлеи — этап COA UI) | `tests/aar_coa_mdmp.test.mjs` (15/15 PASS) |
| 26 | Слияние сенсоров (КБР, РТР с радиогоризонтом/DEM, 1 источник vs 2–3 источника, оптика/ghost/ОШС по РТР) и бледно-красные пунктирные зоны на карте | *(новое усиление MGRS — Волна B)* | `src/sensor_fusion.js`, `src/sensor_viz.js` | перенесено (ядро и визуализация в `master`, проводка в HUD — Волна B) | `sensor_fusion` (22/22), `sensor_viz` (23/23) |
| 27 | Трофейная рация противника, проверка связи вышестоящим командиром и дистанционная блокировка / смена ключей (`arahis_rf`, `tyt_dmr_rf`) | *(новое усиление MGRS — стык `comms_ew` + `sensor_fusion`)* | `src/captured_radio.js` (связка с `src/comms_ew.js`, `src/sensor_fusion.js`) | перенесено (ядро в `master`, проводка в HUD — Волна B/C) | `tests/captured_radio.test.mjs` (10/10 PASS) |
| 28 | Честный ресурс огня «1 ствол = 1 ресурс за ход» + калибровка БК за 10-мин ход и интенсивность огня + эталон обороны 3:1 (резка входящего подавления в окопе `dug_in`) | *(усиление `src/squad_combat.js` + `src/turn_engine.js`)* | `src/squad_combat.js`, `src/turn_engine.js` | в работе (`@FRAGO` + `@WARNO`) | ожидается в `squad_combat.test.mjs` + `turn_engine.test.mjs` (вкл. автотест 1 окоп. отд. vs 3 наст. отд. ~50/50) |
| 29 | Подшаговое одновременное WEGO-движение (sub-stepping 0.5–1 мин) с проверкой LOS/обнаружения на каждом подшаге и честной остановкой в точке встречного контакта | *(усиление `src/turn_engine.js` — Волна B)* | `src/turn_engine.js` | в работе (`@WARNO`) | ожидается в `tests/turn_engine.test.mjs` |

## 2. Интерфейс и HUD (`wargamer-lab/ui/` → `frago-mgrs-lab/ui/`)

| # | Функция / модуль UI | Где в `wargamer-lab` | Где в `frago-mgrs-lab` | Статус | Тесты |
|---|---|---|---|---|---|
| 1 | Боевой HUD, топбар, предходовая сводка, циклер, хитбоксы `>=48px` | `ui/app.js`, `ui/tactical_tablet.js/.css`, `ui/orders.js`, `ui/tablet_touch_hotkeys.js` | `ui/mgrs_app.js`, `ui/tactical_tablet.css`, `index.html` | объединено (Волна A + фиксы QA 1-го цикла) | `tests/real_hud_shell_ui.mjs` (`390×844` + `1280×800` PASS) |
| 2 | Радиальное меню приказов | `ui/radial_menu.js/.css` | `ui/radial_menu.js/.css` | перенесено (1:1 + мобильный тач-гард и `0px` перекрытия `#radialPromptPill`) | `tests/real_hud_shell_ui.mjs` (вкл. реальный CDP touch tap) PASS |
| 3 | Карта 2D OSM/OpenTopoMap, маршруты, сетка MGRS, грунты | `ui/map.js`, `ui/render.js` | `ui/mgrs_map_layer.js` | объединено (2D без гексов) | `tests/mgrs_map_layer.test.mjs` (26/26 PASS) |
| 4 | Тактические знаки НАТО APP-6D / Наказ №140, SVG-иконки | `ui/nato_symbol_renderer.js`, `ui/symbols.js`, `ui/order140_bridge.js`, `ui/action_icons_sync.js`, `ui/weapon_icons.js` | `src/nato_symbol_renderer.js`, `ui/mgrs_symbols_layer.js` | объединено | `mapsigns` (11/11), `mgrs_symbols_layer` (7/7) |
| 5 | 2-состоятельная карточка, состав бойцов, 5 шкал Unit Entity + мораль/связь, `Приказы: X/Y` | `ui/unit_command_sheet.js/.css`, `ui/unit_entity_p0_ui.js` | `ui/mgrs_card_roster.js` | объединено (Волна B+C в HUD) | `tests/mgrs_card_roster.test.mjs` (161/161 PASS) |
| 6 | Сохранение с историей ходов (P0) и легенда-тултип (P2) | *(новое в MGRS)* | `src/save_history.js`, `ui/mgrs_legend_tooltip.js` | перенесено / в HUD | `save_history` (15/15), `mgrs_legend_tooltip` (20/20) |
| 7 | Мёртвые копии панелей | `ui/panels.js`, `ui/menu_tablet.js` | удалены (`0190edb`) | очищено (Волна C техдолг) | `0` ссылок в репо, Chrome PASS |
| 8 | 2.5D-виды | `ui/geo25d_view.js`, `ui/geo25d_campaign_view.js` | — | не переносится (правило: только плоский 2D) | — |
| 9 | Экран завершения партии / AAR, ОВгП и инженерка в радиалке | `ui/aar_tablet.js/.css`, `ui/jfs_aar_ui.js` | `ui/mgrs_app.js`, `ui/tactical_tablet.css`, `index.html` | объединено (Волна B+C в HUD) | `tests/real_hud_shell_ui.mjs` PASS |
| 10 | Слой тумана войны, КБР/РТР-зоны, `ghost`-контакты и сенсоры на карте | `ui/istar_layer.js/.css`, `ui/istar_editor.js/.css`, `ui/istar_symbols.js` | `ui/mgrs_map_layer.js`, `src/sensor_viz.js` | объединено (Волна B+C в HUD; редактор NAI/TAI — в плане COA/ISTAR UI) | `tests/mgrs_map_layer.test.mjs` (27/27 PASS) |
| 11 | Оверлеи и радиалка COA / FSCM | `ui/coa_fscm_overlay.js`, `ui/coa_map_style.js`, `ui/coa_radial.js/.css`, `ui/coa_unit_orders_radial.js/.css` | — | осталось (этап COA UI) | — |
| 12 | Экраны MDMP, кампании, главное меню, обучение | `ui/mdmp_*.js/.css`, `ui/hq_mdmp_polish.js`, `ui/campaign_screen.js`, `ui/main_menu.js`, `ui/tutorial_coach.js` | — | осталось (этап MDMP/кампания UI) | — |

## 3. Расширения тактического ядра (Блоки 1–10)

| Блок | Состав | Модули | Статус | Тесты |
|---|---|---|---|---|
| Блок 1 | Типы службы, офицерское владение оружием, цикл OODA | `src/soldier_model.js`, `src/squad_combat.js`, `src/turn_engine.js` | в `master` | `soldier_model`, `squad_combat`, `turn_engine` |
| Блок 2 | Сенсорная физика (GMTI, дальность без ЛД, высоты, FOV/зум, клин, горизонт, суточный ТПВ) | `src/fow_istar.js`, `src/sensor_fusion.js` | в `master` | `fow_istar`, `sensor_fusion` |
| Блок 3 | БпЛА автономность, ложные цели, NOGNSS, OECM, NOCOMM + офлайн-буфер + бейджи HUD | `src/istar_tasks.js`, `src/comms_ew.js`, `src/fire_support.js`, `ui/mgrs_map_layer.js`, `ui/mgrs_app.js`, `ui/mgrs_card_roster.js` | в `master` | `istar_logistics`, `comms_morale`, `fire_support_engineering`, `mgrs_card_roster` |
| Блок 4 | Доктрина (наследование, ROE/WCS, WRA, приоритеты, EMCON) | `src/doctrine_roe_wra.js`, `src/turn_engine.js` | в `master` | `doctrine_roe_wra`, `turn_engine` |
| Блок 5 | Повреждения техники (mission kill, 4 взрывателя, 5 БЧ, КВО/отказы, пожар, КОЭП/КАЗ) | `src/vehicle_damage_ballistics.js`, `src/turn_engine.js` | в `master` | `vehicle_damage_ballistics`, `turn_engine` |
| Блок 6 | Планировщик миссий/зон/карусель БпЛА/челнок/разделение + 2-уровневая логистика и ремонт | `src/mission_planner.js`, `src/logistics_economy.js` | в `master` | `mission_planner`, `logistics_deep` |
| Блок 7 | Окружающая среда (11 типов Land Cover, Skyline, уклоны, облачность/осадки/ветер/луна/рефракция/зоны) | `src/environment_weather.js`, `src/terrain_dem.js` | в `master` | `environment_weather`, `terrain_dem` |
| Блок 8 | 4-уровневая классификация контактов, условный AOU, кросс-корреляция, честная BDA, пристрелка (8.2 отклонён) | `src/sensor_fusion.js`, `src/fire_support.js` | в `master` | `sensor_fusion`, `fire_support_engineering` |
| Блок 9 | LOS-заливка, гипсометрия, 8 тактических слоёв, инфо по точке кликом, OOB горячих точек, разбор отказа огня с ручным override, ЗСО/НЗО/ПЗО + TOT + режимы огня | `src/concentrated_fire.js`, `src/tactical_overlays.js`, `ui/tactical_panels.js`, `ui/mgrs_map_layer.js`, `ui/mgrs_app.js` | в `master` | `concentrated_fire`, `tactical_overlays`, `tactical_panels_ui`, `real_hud_shell_ui` |
| Блок 10 | Генератор быстрого боя (ЛБС/граница кликом, авто-враг), ручное сохранение + 2D-повтор без FoW, справочник «ОВТ», резерв батальона и старший начальник (10.1/10.5/автосейв отклонены) | `src/quick_battle.js`, `ui/quick_battle_modal.js`, `src/higher_hq_reserves.js`, `src/ovt_catalog.js`, `src/battle_replay.js`, `ui/tactical_panels.js` | в `master` | `quick_battle`, `quick_battle_ui`, `higher_hq_ovt`, `battle_replay`, `tactical_panels_ui`, `real_hud_shell_ui` |

## 4. Бэклог на следующие волны

- **Волна провайдеров местности и подложек (в работе):** адаптер провайдеров (`FABDEM v1.2`, `Copernicus GLO-30`, `ESA WorldCover 10m`, `ISRIC SoilGrids 250m`, `OSM` гидрография/здания с локальным кэшем и 100% офлайн-откатом, без запекания тяжёлых растров в git), физика этажей/крыш OSM-зданий + тумблер «3D-здания» на 2D Canvas, подложка космической съёмки Esri World Imagery.
- **Будущий этап (пока НЕ реализовывать):** перевод рендера карты на локальный **MapLibre GL JS** (полноценный 3D-наклон/поворот камеры, 3D-экструзия зданий и 3D-рельеф).
