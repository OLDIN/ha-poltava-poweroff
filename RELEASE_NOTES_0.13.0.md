# Release 0.13.0

Released: 2026-12-21

## ✨ Features

- feat: tell an outage that ran past the schedule from an accident. poe.pl.ua registers an outage of the hourly schedule (ГПВ) as an accident too, e.g. when it lasts longer than the schedule says. The card now says "Довше за графік" (or "Продовжили до HH:MM, далі графік") for it and keeps "Аварія" for real breakdowns. New attributes: `scheduled` on `binary_sensor.poweroff_emergency` and its event, `emergency_scheduled` on `sensor.power_state`.

## 🔄 Update Instructions

1. Update via HACS or manually pull the latest version
2. Restart Home Assistant
3. Clear browser cache if needed
