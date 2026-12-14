# Schedule diff in the tooltip Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The "Графік оновлено" tooltip shows what the last schedule change was, outage by outage.

**Architecture:** The coordinator keeps the last per-day diff on `QueueState`, saves it in the Store and exposes
it as the `schedule_last_change` attribute. The card turns it into rows (variant Б) above the freshness rows.

**Tech Stack:** Python (HA custom integration, pytest + pytest-homeassistant-custom-component), vanilla JS card (vitest + jsdom).

**Spec:** `docs/superpowers/specs/2026-12-14-schedule-diff-tooltip-design.md`

## Global Constraints

- Card copy in Ukrainian, exactly: "Сьогодні", "Завтра", "Вчора", ": графік опубліковано", "без відключень",
  "почнеться на X пізніше/раніше", "закінчиться на X пізніше/раніше", "скасовано", "нове відключення",
  "без світла на X більше/менше", "змінено".
- Tooltip max width stays 300 px.
- Python tests: `PATH="$PWD/.venv-ha/bin:$PATH" pytest`; JS: `npm test`.
- Commit Python code and Python tests separately (pre-commit `mypy` fails on both in one commit).

## Review Focus

- Change at 23:59, viewed after midnight: the day label is relative to now ("Вчора"), not stored.
- Outage ending at midnight is stored with `end` 0: must compare as 24, never as "earlier".
- Corrupted Store entry for `schedule_last_change` must not break loading the cache.
- An empty `schedule_last_change` (first fetch, old Store) renders the tooltip exactly as before.
- View queue switch: the tooltip shows the view queue's own last change, not the home one.

---

### Task 1: Integration keeps and exposes the last change

**Files:**
- Modify: `custom_components/poltava_poweroff/coordinator.py`
- Test: `tests/test_coordinator.py`

**Interfaces:**
- Produces: `schedule_diff(before: Schedule, after: Schedule, today: date) -> list[dict[str, Any]]`
  returning `{"date", "type", "before", "after"}` items (`type` "published"/"changed", periods as
  `[{"start": float, "end": float}]`, `before` is `[]` for a published day), today and later only, `[]`
  when `before` is empty. `schedule_changes()` builds its event payloads from it.
- Produces: `QueueState.last_change: list[dict[str, Any]]`, Store key `schedule_last_change`,
  attribute `schedule_last_change` in `queue_attributes()`.

- [ ] **Step 1: Failing tests** in `tests/test_coordinator.py`:
  - `test_last_change_is_exposed_and_survives_restart`: fetch TODAY/TOMORROW, then fetch
    `(TODAY, [PowerOffPeriod(9, 12, False)])`; `coord.queue_attributes(coord.home)["schedule_last_change"]`
    `== [{"date": <tomorrow iso>, "type": "changed", "before": [{"start": 9.0, "end": 11.0}], "after": [{"start": 9.0, "end": 12.0}]}]`;
    a new coordinator after `async_load_cache()` has the same attribute.
  - `test_last_change_empty_on_first_fetch`: after one fetch the attribute is `[]`; an unchanged second fetch keeps the previous value.
  - `test_last_change_for_view_queue`: switching to queue "2-1" and changing it gives the select-style attributes
    (`queue_attributes(coord.view)`) a change for 2-1, while the home queue's stays `[]`.
  - `test_corrupted_last_change_is_ignored`: `QueueState.from_json("4-1", {"schedule": {}, "schedule_last_change": "junk"}).last_change == []`
    and the same for `[{"date": 1}]`.
- [ ] **Step 2:** run `pytest tests/test_coordinator.py` → the new tests fail.
- [ ] **Step 3:** implement `schedule_diff`, set `last_change` in `QueueState.apply` when the schedule changed,
  serialize in `to_json`/`from_json` (keep only items with str `date`, str `type` and list periods of numbers),
  add the attribute; rewrite `schedule_changes` on top of `schedule_diff` (existing tests unchanged).
- [ ] **Step 4:** full `pytest` passes.
- [ ] **Step 5:** commit code, then tests (two commits).

### Task 2: Card renders the diff (variant Б)

**Files:**
- Modify: `custom_components/poltava_poweroff/www/poweroff-timeline-card.js` (`renderUpdatedLine`, styles, bump `CARD_VERSION`)
- Test: `tests/js/poweroff-timeline-card.test.js` (`describe('Schedule diff tooltip')`)

**Interfaces:**
- Consumes: `schedule_last_change` attribute from Task 1.
- Produces: `diffSegments(before, after)` → `[{kind: 'shift'|'added'|'removed'|'regroup', before: [[s,e]], after: [[s,e]]}]`
  (hours, end 0 → 24, identical outages dropped, grouped by overlap) and `renderScheduleDiff(changes)` → HTML string.

- [ ] **Step 1: Failing tests** (all on `.updated-tooltip` text / classes):
  - shift start 20→20.5, end 22.5 on today: contains "Сьогодні", "20:00", "20:30–22:30", "почнеться на 30 хв пізніше", the phrase has class `good`.
  - end 22.5→23 → "закінчиться на 30 хв пізніше" with class `bad`; both ends moved, same length → grey (no good/bad).
  - removed 9–11.5 → "скасовано" (good); added 23.5–0 → "23:30–24:00" and "нове відключення" (bad); unchanged 14–16 not shown.
  - split 20–23 → 20–21, 22–23: "без світла на 1 год менше".
  - published tomorrow with `after: []` → "Завтра, DD.MM: графік опубліковано" and "без відключень".
  - date = yesterday → "Вчора"; `schedule_last_change` missing or `[]` → tooltip text equals the current one.
- [ ] **Step 2:** `npm test` → the new tests fail.
- [ ] **Step 3:** implement; rows go before the existing rows with a separator; label colour classes `good` (rgb(144 238 144)), `bad` (#ff7f7c).
- [ ] **Step 4:** `npm test` passes (image snapshots unchanged).
- [ ] **Step 5:** commit.

### Task 3: Docs and live check

**Files:**
- Modify: `README.md` (line ~166, the tooltip paragraph; attributes if listed)

- [ ] **Step 1:** README: the tooltip also shows the last change.
- [ ] **Step 2:** dev HA (`scripts/dev_ha_ui.sh`): change the mock schedule, open the tooltip, screenshot.
- [ ] **Step 3:** commit, PR.
