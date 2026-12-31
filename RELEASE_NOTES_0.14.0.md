# Release 0.14.0

Released: 2026-12-31

## ✨ Features

- feat: the centre of the ring says what matters now: "Світло є" or "Світла немає", until when and how long is left. On the tomorrow tab it gives the hours without power. The queue is named there only when the queue chip is hidden.
- feat: a white hand on the ring shows the current time.
- feat: the outages of the day are listed under the ring with exact times. The past ones are crossed out and the next one is outlined.
- feat: the legend counts the hours of the day with and without power.
- feat: the day switch says "Сьогодні" and "Завтра" in words. "Завтра" is dimmed until its schedule is published.
- feat: a palette for colour blindness: orange outages and blue power instead of pink and green. Set "Палітра" in the card editor or `palette: colorblind` in YAML.

## 🔧 Changes

- The line "Наступне відключення…" under the ring is gone: the centre says it. The line stays for what does not fit there: an accident, switching after an outage, the power sensor disagreeing with the schedule.

## 🔄 Update Instructions

1. Update via HACS or manually pull the latest version
2. Restart Home Assistant
3. Reload the dashboard page on every device
