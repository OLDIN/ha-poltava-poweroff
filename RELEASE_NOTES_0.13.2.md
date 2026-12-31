# Release 0.13.2

Released: 2026-12-31

## 🐛 Bug Fixes

- fix: the day changes at midnight sharp. Until now the entities kept yesterday's "today" and "tomorrow" until the next poll, so for up to 5 minutes after midnight the card showed yesterday's schedule under today's date, and today's under tomorrow's. The attributes `poweroff_periods_today` / `poweroff_periods_tomorrow` and `today_known` / `tomorrow_known` are now rewritten at 00:00:00, without a request to the site.
- fix: after midnight the card returns to the "Сьогодні" tab. It used to stay on "Завтра" and show an empty day when tomorrow's schedule was not published yet. A tab picked by hand is now kept until midnight.
- fix: another queue viewed on the card is asked for again right after midnight. Its saved answer was one day off for up to 5 minutes.

## 🔄 Update Instructions

1. Update via HACS or manually pull the latest version
2. Restart Home Assistant
3. Clear browser cache if needed
