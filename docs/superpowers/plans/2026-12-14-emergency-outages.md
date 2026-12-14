# Emergency outages by address — implementation plan

> Steps are checkboxes; TDD: write the failing test, run it, implement, run it again. **Do not commit or push**
> (the user decides later). Branch `feat/emergency-outages` is already checked out.

**Goal:** when the home has no power although the schedule says it should, ask poe.pl.ua about the home address
and show the registered emergency outage and the expected return on the card.

**Test commands:** Python `PATH="$PWD/.venv-ha/bin:$PATH" pytest -q`; card `npm test`. Run the relevant one before
changing anything to know the baseline.

## Spec (approved by the user)

- Integration options get a power sensor (binary_sensor, `on` = power present) and the home address as on
  poe.pl.ua. Without both, nothing below exists or runs.
- The address is requested ONLY while monitoring. Monitoring starts when the sensor is `off` and no outage is
  scheduled now; it stops only when the sensor reports `on` (no request then). `unavailable`/`unknown` neither
  starts nor stops it. First request immediately, then every 5 minutes, also past the expected end.
- Monitoring also starts when a scheduled outage ends and the power is still off.
- "Scheduled now" includes the 15 minutes before a scheduled start (queues are switched off a bit early; without
  this every ordinary early cut would poll the site for the whole outage). Schedule unknown = not scheduled.
- POE not answering: state unknown, never "no accident". A known accident is kept (marked stale) if a later
  request fails.
- Return time = expected end of the accident, or the end of the scheduled outage that covers that moment,
  whichever is later.
- The card hatches the accident window (pink with darker red diagonal stripes), says when power returns and
  computes the battery reserve against that time. Schedule polling is unchanged.

## Global constraints

- The user's real address and account never appear in the repo, tests or logs (no address in log messages at all).
  Test data = the public fixtures `tests/fixtures/poe_address_{accident,no-outage,multi}.json`.
- UI copy is Ukrainian; code and comments English. Follow the style of the neighbouring code.
- No new runtime dependencies (`cloudscraper`, as in `sources/poe.py`, run in a thread).

## Backend/card contract (home queue only, in `sensor.power_state` attributes)

`emergency_start`, `emergency_end`, `emergency_return`: ISO datetimes with offset or `null`. All three are `null`
unless monitoring and an accident is registered. `emergency_end` may be `null` while `emergency_start` is set
(POE gave no estimate) — then `emergency_return` is `null` too. `emergency_end` may be in the past (overdue);
then `emergency_return` is `null` unless a scheduled outage still running gives a later time.

## Task 1: POE address client — `custom_components/poltava_poweroff/poe_address.py`, `tests/test_poe_address.py`

`POST {BASE}/<script>`, `BASE = os.environ.get("POLTAVA_POWEROFF_POE_ADDRESS_URL", "https://www.poe.pl.ua/customs")`,
headers `X-Requested-With: XMLHttpRequest`, `Referer: https://www.poe.pl.ua/`, form field `disconn` = JSON.

- Lookups, `search-disconnection-cabinet.php`: `{"operation_type": "city"|"street"|"building", "filial_id",
  "city_id", "street_id"}` -> `[{"instance_id", "instance_name"}]` (building: the house is `instance_name`).
  City needs only `filial_id`; street adds `city_id`; building adds both.
- Status, `disconnectinforesult-cabinet.php`: `{"cityid", "streerid" (sic), "house"}`.
- District ids (`FILIALS: dict[str, str]`), copy from the site: 102 Великокохнівська дільниця, 103 Гадяцька,
  104 Глобинська, 112 Горішньоплавнівська, 105 Гребінківська, 106 Диканська, 108 Зінківська, 109 Карлівська,
  110 Кобеляцька, 111 Козельщинська, 113 Котелевська, 114 Красногорівська, 115 Кременцуцька об’єднана філія,
  116 Лохвицька, 117 Лубенська об’єднана філія, 118 Машівська, 119 Миргородська об’єднана філія,
  120 Новосанжарська, 121 Оржицька, 122 Пирятинська, 131 Полтавська дільниця районних електромереж,
  123 Полтавська об’єднана філія. The page lists more; verify the full list against
  https://www.poe.pl.ua/disconnection/poshuk-vidkliuchennia-za-osobovym-rakhunkom/ (a GET).

Produces: `Address(filial_id: str, city_id: str, street_id: str, house: str)`;
`Accident(accident_id: int, start: datetime, expected_end: datetime | None, message: str, queue_info: str,
planned_message: str | None)`; `parse_status(payload) -> Accident | None`; `AmbiguousAddress(ScraperError)`;
`class PoeAddressClient` with `async cities(filial_id)`, `async streets(filial_id, city_id)`,
`async houses(filial_id, city_id, street_id)` (each `list[tuple[str, str]]` of (id, name)) and
`async status(address) -> Accident | None`. All failures raise `ScraperError` (from `sources.base`).

- [x] Tests: accident fixture -> id 3746416, start 2026-12-14 18:01+02:00, expected_end 22:09+02:00 (the text has
  double spaces); no-outage -> `None`; multi -> raises `AmbiguousAddress` (it has `accident_id: null` and
  `message_type: 0`, so it must be told apart by the "декілька підключень" text); accident text without an end ->
  `expected_end is None`; `[]`, HTML, HTTP 500, unknown message with null id -> `ScraperError`.
  `accident_date` is the request time, never use it.

## Task 2: monitoring — `custom_components/poltava_poweroff/emergency.py`, `tests/test_emergency.py`

`class EmergencyMonitor(hass, coordinator, client, address, power_entity)`: `async_start()`, `async_stop()`,
`active: bool`, `accident: Accident | None`, `known: bool` (False = never got an answer in this episode),
`stale: bool`, `checked_at`, `return_at() -> datetime | None`.
Triggers: state changes of the sensor and `async_track_time_change(second=0)` (local check every minute; a
request only when 300 s passed since the last one of this episode). Never two requests at once. An answer that
arrives after the power came back is dropped. `coordinator.intervals(coordinator.home)` gives the schedule.
Event types (const.py): `registered`, `end_changed`, `cleared`, sent with a dispatcher signal
`signal_emergency(entry_id)`; `cleared` also when the power returns or POE drops the record.
Every change calls `coordinator.async_update_listeners()`; `queue_attributes` adds the three contract keys for the
home queue only. Created in `async_setup_entry` when options are complete, stopped on unload.

- [x] Tests (fake client, real hass, frozen time): power on -> no request; off with nothing scheduled -> one
  request at once, second after 5 min, none after 1 min; off inside a scheduled outage -> none, and the first one
  when it ends with power still off; off 10 min before a scheduled start -> none; `unavailable` -> none and does
  not stop an active episode; sensor `on` -> monitoring stops, `cleared` fired, no extra request; client error ->
  `known is False`; error after an accident -> accident kept, `stale`; end 22:01 with schedule 20:00–22:30 ->
  return 22:30, `emergency_return` attribute too; answer arriving after power returned changes nothing.

## Task 3: options flow and entities

`config_flow.py`: `OptionsFlow` (use `OptionsFlowWithReload` if the installed HA has it; the existing reconfigure
flow uses `async_update_reload_and_abort`, so do not add an update listener beside it). Steps: `init` (power sensor
EntitySelector domain binary_sensor, district SelectSelector; both optional — leaving either empty saves empty
options) -> `city` -> `street` -> `house` (searchable dropdown SelectSelector, fed by the client). After `house`
call `status()` once: `AmbiguousAddress` -> error `ambiguous_address` on the form, `ScraperError` ->
`cannot_connect`. Option keys: `power_entity, filial_id, city_id, street_id, house`.
`binary_sensor.py` (add `Platform.BINARY_SENSOR`): device_class problem, name "Poweroff emergency", unique id
`{entry_id}-emergency`; on = accident, off = none or not monitoring, unknown = monitoring and not `known`.
Attributes: `start, expected_end, return_at, message, queue_info, planned_message, monitoring, last_checked,
data_stale`. `event.py`: a second event entity "Poweroff emergency" with the three types and the same data.
Entities exist only when the monitor does. Update `strings.json`, `translations/uk.json`, `translations/en.json`
and add a short README section.

- [x] Tests: options flow happy path stores the five keys; ambiguous address shows the error; empty sensor stores
  `{}`; entities absent without options, present with them and follow the monitor's state.

## Task 4: card — `www/poweroff-timeline-card.js`, `tests/js/poweroff-timeline-card.test.js`

Reads the contract attributes of the home queue. Shown = home queue, `emergency_start` set, and the card's
`power_entity` does not say `on`.

- Hatch: from the sensor's `since` (else `emergency_start`) to `emergency_end` (to now when overdue or unknown),
  clipped to the displayed day (today/tomorrow), following the spiral half-hour arcs, the current slot widened
  like its segment; drawn above the segments and below hour labels and the battery/charge marks. Fill: SVG
  pattern, `rgb(255 182 193)` with `#c62f45` diagonal stripes (width 4 of 9), pattern id unique per card.
- Legend gets "Аварія" (striped dot) only while shown.
- Next line / first chip when `emergency_return` is in the future: value "Увімкнуть о HH:MM" (`formatWhen` style),
  label "Аварія до HH:MM, далі графік" if return differs from end, else "Аварія, світла немає з HH:MM".
  When the end is overdue and there is no return: value "Світла немає з HH:MM", label
  "Аварія, обіцяли о HH:MM". No estimate at all: label "Аварія, час увімкнення невідомий".
- Battery chip: with a known return use it instead of `next_on` and `returnUnknown = false`.

- [x] Tests: hatch paths present and legend shown with an accident; absent when the sensor is `on`, when another
  queue is viewed, when attributes are null; the three label variants; battery shortfall computed against
  `emergency_return`; existing snapshot tests unchanged.

## Review focus

1. Ordinary scheduled outage, switched off a few minutes early -> no requests.
2. HA restart while the power is off (sensor first `unavailable`) -> monitoring starts once it reports `off`.
3. Accident that crosses midnight -> hatch on both day tabs, label says "завтра".
4. Options saved, then the queue is reconfigured -> options survive, one monitor, no duplicate requests.
5. Sensor flapping off/on/off quickly -> no overlapping requests, no stale accident after "on".
