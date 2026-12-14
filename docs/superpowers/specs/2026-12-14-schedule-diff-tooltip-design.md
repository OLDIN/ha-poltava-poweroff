# What changed in the schedule: diff in the "Графік оновлено" tooltip — design

## Intent
The tooltip over "Графік оновлено сьогодні о 20:30" only says when the site answered. The user cannot tell
what changed. Show the last change: which outages moved, were cancelled or added, and whether a day was
just published (that also moves "Графік оновлено").

## Goals
- The tooltip lists the last change, per day it touched, above the "Дані з сайту отримано" row.
- Only changed outages are shown, in words (variant Б, chosen 2026-12-14; mockups in the vault note
  `ha-poltava-poweroff`, files `poweroff-diff-*-2026-12-14.png`).
- Works for the view queue too, and survives an HA restart.

## Non-goals
- No history of changes: only the last one.
- The "Графік оновлено …" line itself and the `event.poweroff_schedule_changed` payload stay as they are.

## Anti-goals
- A day label must stay right after midnight: a change made "today" is shown as "Вчора" the next day.
- No change info after the very first fetch (nothing to compare with), as for the event.

## Approaches considered
- A: whole day "було / стало" in two rows. Simple, but with several outages the difference is hard to find.
- **Б (chosen):** only changed outages, with a phrase ("почнеться на 30 хв пізніше", "скасовано",
  "нове відключення"); green = more light, red = less.
- В: two 24-hour strips. Half an hour is ~6 px in a 300 px tooltip: the most common change is invisible.

## Data
- `QueueState.last_change`: per-day diff of the last schedule change, set together with `changed_at`,
  saved in the Store (`schedule_last_change`), restored defensively (bad data → empty).
- Computed for every queue; the event is still dispatched for the home queue only.
- Exposed in `queue_attributes` as `schedule_last_change`:
  `[{"date": "2026-12-14", "type": "changed" | "published", "before": [{"start": 20.0, "end": 22.5}], "after": [...]}]`.
  Hours as floats like `poweroff_periods_today`; `end` 0 means midnight (24).

## Card
- Day header: "Сьогодні, 14.12" / "Завтра, 15.12" / "Вчора, 13.12" / "16.12", from `date` at render time.
  A published day: "Завтра, 15.12: графік опубліковано" and its outages (or "без відключень").
- A changed day: drop identical outages; group the rest by overlap.
  - one old ↔ one new: show only the moved boundary (`~~20:00~~ → 20:30–22:30`), phrase per boundary
    ("почнеться/закінчиться на X пізніше/раніше"); colour by the outage length: shorter green, longer red,
    same length grey.
  - new without old: "нове відключення" (red); old without new: "скасовано" (green, struck through).
  - several ↔ several (split/merge): `old list → new list`, "без світла на X більше/менше" or "змінено".
- Durations with the card's `formatSpan` ("30 хв", "1 год 30 хв").
- Tooltip width stays ≤ 300 px.
