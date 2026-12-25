# Release 0.13.1

Released: 2026-12-25

## 🐛 Bug Fixes

- fix: a late switch-on after a scheduled outage is no longer an emergency. The schedule leaves half an hour for switching after every outage, and during it the card now says "Увімкнуть до HH:MM" instead of "Довше за графік", with no `registered` event. A real accident in that half hour is still reported at once. New attribute: `switching_until` on `sensor.power_state`.
- fix: poe.pl.ua often leaves the old end time in its record when it cuts an outage short. The card now gives such a time as the latest one ("можуть і раніше") and says that it may be outdated. New attributes: `schedule_end` on `binary_sensor.poweroff_emergency` and its event, `emergency_schedule_end` on `sensor.power_state`.
- fix: the legend is laid out in two even columns.

## ✨ Features

- feat: the text of poe.pl.ua, word for word. While an emergency is shown, tap the next-outage line or chip (ⓘ) to open it. New attribute: `emergency_message` on `sensor.power_state`.

## 🔄 Update Instructions

1. Update via HACS or manually pull the latest version
2. Restart Home Assistant
3. Clear browser cache if needed
