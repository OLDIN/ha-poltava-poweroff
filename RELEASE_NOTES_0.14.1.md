# Release 0.14.1

Released: 2026-12-31

## 🔧 Changes

- The centre of the ring gives the hours of the day again: "−10 +14 год", without and with power, in the colours of the ring. The tomorrow tab gives the same.
- The centre no longer repeats the time of the outlined interval ("до 15:00"): it says the state and how long is left. A time stays there only when no interval shows it, such as an outage that comes tomorrow.
- The legend of pink and green is gone: the totals in the centre name the colours. It shows only for "Не вимкнули", "Аварія" and "Довше за графік".
- With a battery or charge sensor the chip of a plain scheduled outage ("Наступне відключення", "Світло з'явиться") is gone: the outlined interval says it. The chip stays for an accident, switching and the power sensor disagreeing with the schedule.

## 🔄 Update Instructions

1. Update via HACS or manually pull the latest version
2. Restart Home Assistant
3. Reload the dashboard page on every device
