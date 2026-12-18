# Release 0.12.0

Released: 2026-12-18

## ✨ Features

- feat: keep the viewed queue per device instead of sharing it. Looking at another queue on one phone no longer switches the card for everyone else. The card stores the choice in the browser and asks the new `poltava_poweroff.get_queue_schedule` service for that queue's schedule.

## 🔄 Update Instructions

1. Update via HACS or manually pull the latest version
2. Restart Home Assistant
3. Clear browser cache if needed
4. Each device picks its queue once again (the old shared choice is no longer used)
