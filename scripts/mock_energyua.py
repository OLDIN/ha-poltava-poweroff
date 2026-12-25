"""Mock energy-ua.info and poe.pl.ua server for dev/e2e.

Serves /cherga/<group> (energy-ua.info) and POST /customs/newgpv-info.php (poe.pl.ua) in the same
HTML format as the real sites (in Ukrainian, like the sites) and has test endpoints to "break" them live:

  GET  /_test/state                 — current mode and schedule
  POST /_test/mode   {"mode": "..."} — ok | nodata | http500 | garbage | timeout
  POST /_test/schedule {"group": "4-1", "today": [[8, 9.5]], "tomorrow": [[9, 11]] | null}
  POST /_test/delay  {"seconds": 2}  — slow site (shows the card's loading state)
  POST /_test/poe    {"mode": "..."} — poe.pl.ua on its own: same | ok | down | empty | timeout
                                        (same = follow /_test/mode; empty = "not published")
  POST /_test/accident {"mode": "none", "minutes": 180, "ago": 0}   ("ago": minutes since it began)
                                      — address status: none | accident | scheduled | ambiguous | down
                                        (scheduled = an outage of the hourly schedule registered as an accident)

Also mocks the address search (search-disconnection-cabinet.php, disconnectinforesult-cabinet.php);
/_test/state counts status requests in "address_hits".

Standalone:  python scripts/mock_energyua.py   (port from POLTAVA_MOCK_PORT, default 8798)
"""

from __future__ import annotations

import asyncio
import json
import os
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from aiohttp import web

DEFAULT_SCHEDULE: dict[str, dict[str, list | None]] = {
    "default": {
        "today": [[8, 9.5], [14, 16], [20, 22]],
        "tomorrow": [[9, 11], [15, 17.5], [21, 22.5]],
    },
}


def _hhmm(value: float) -> str:
    value = float(value)
    h = int(value) % 24
    m = round((value - int(value)) * 60)
    return f"{h:02d}:{m:02d}"


def _day_block(title: str, label: str, periods: list | None) -> str:
    if periods is None:
        # the day is announced but has no schedule yet (like the real site in the evening)
        return f'<h4 class="ch_day_title">Відключення {title}</h4>'
    hours = []
    for hour in range(24):
        active = any(float(s) <= hour < (24 if float(e) == 0 else float(e)) for s, e in periods)
        cls = "hour_active" if active else ""
        hours.append(
            f'<div class="scale_hours_el"><span class="hour_info"><i class="hour_info_from">{hour:02d}:00</i>'
            f'<i class="hour_info_to">{(hour + 1) % 24:02d}:00</i></span><span class="hour_status {cls}"></span></div>'
        )
    spans = "".join(f"<span>З <b>{_hhmm(s)}</b> до <b>{_hhmm(e)}</b>, тривалість</span>" for s, e in periods)
    info = (
        f'<div class="scale_info_periods"><h4 class="scale_info_title">Періоди відключень на {label}</h4>'
        f'<div class="periods_items">{spans}</div></div>'
        if periods
        else ""
    )
    return f'<h4 class="ch_day_title">Відключення {title}</h4><div class="scale_hours new_scale">{"".join(hours)}</div>{info}'


def render_page(group: str, today: list | None, tomorrow: list | None) -> str:
    q = group.replace("-", ".")
    return (
        "<!DOCTYPE html><html><head><meta charset='utf-8'>"
        f"<title>Графік відключень світла у Полтавській області (сьогодні): {q} черга</title></head>"
        f"<body><main><div class='container'>{_day_block('сьогодні', 'сьогодні', today)}"
        f"{_day_block('завтра', 'завтра', tomorrow)}</div></main></body></html>"
    )


def render_poe(schedules: dict[str, list]) -> str:
    """poe.pl.ua answer: the "periods by queue" list for every sub-queue that has a schedule."""
    items = "".join(
        f"<li><b>{q}</b> — "
        + ", ".join(f"<span>{_hhmm(s)}–{'24:00' if float(e) == 0 else _hhmm(e)}</span>" for s, e in periods)
        + "</li>"
        for q, periods in schedules.items()
    )
    return (
        '<div class="gpvinfodetail">ГПВ (mock)<p class="gpv-title">Періоди відключень за чергами</p>'
        f'<ul class="gpv-periods">{items}</ul></div>'
    )


GROUPS = [f"{a}-{b}" for a in range(1, 7) for b in (1, 2)]


def build_app() -> web.Application:
    app = web.Application()
    app["mode"] = os.environ.get("POLTAVA_MOCK_MODE", "ok")
    app["schedule"] = {k: dict(v) for k, v in DEFAULT_SCHEDULE.items()}
    app["hits"] = 0
    app["delay"] = float(os.environ.get("POLTAVA_MOCK_DELAY", "0"))
    app["poe_mode"] = os.environ.get("POLTAVA_MOCK_POE_MODE", "same")
    app["accident"] = {"mode": "none"}
    app["address_hits"] = 0

    async def cherga(request: web.Request) -> web.StreamResponse:
        app["hits"] += 1
        group = request.match_info["group"]
        mode = app["mode"]
        if app["delay"]:
            await asyncio.sleep(app["delay"])
        if mode == "http500":
            return web.Response(status=502, text="<html><body>502 Bad Gateway</body></html>", content_type="text/html")
        if mode == "garbage":
            return web.Response(
                text="<html><title>Just a moment...</title>Checking your browser</html>", content_type="text/html"
            )
        if mode == "timeout":
            await asyncio.sleep(120)
        sched = app["schedule"].get(group) or app["schedule"]["default"]
        if mode == "nodata":
            return web.Response(text=render_page(group, None, None), content_type="text/html")
        return web.Response(text=render_page(group, sched["today"], sched["tomorrow"]), content_type="text/html")

    async def poe(request: web.Request) -> web.StreamResponse:
        """POST /customs/newgpv-info.php  seldate={"date_in": "DD-MM-YYYY"}"""
        mode = app["poe_mode"]
        if mode == "same":
            mode = {"ok": "ok", "nodata": "empty", "timeout": "timeout"}.get(app["mode"], "down")
        if app["delay"]:
            await asyncio.sleep(app["delay"])
        if mode == "timeout":
            await asyncio.sleep(120)  # longer than the integration's request timeout
        if mode == "down":
            return web.Response(status=522, text="error code: 522")
        if mode == "empty":
            return web.Response(text="")
        form = await request.post()
        day = datetime.strptime(json.loads(str(form["seldate"]))["date_in"], "%d-%m-%Y").date()
        today = datetime.now(ZoneInfo("Europe/Kyiv")).date()
        key = "today" if day == today else "tomorrow" if day == today + timedelta(days=1) else None
        schedules = {}
        for group in GROUPS:
            sched = app["schedule"].get(group) or app["schedule"]["default"]
            if key and sched.get(key) is not None:
                schedules[group.replace("-", ".")] = sched[key]
        return web.Response(text=render_poe(schedules) if schedules else "", content_type="text/html")

    async def address_search(request: web.Request) -> web.Response:
        query = json.loads(str((await request.post())["disconn"]))
        names = {"city": (11389, "місто Полтава"), "street": (1, "вул. Тестова"), "building": (1, "1")}
        item_id, name = names[query["operation_type"]]
        return web.json_response([{"instance_id": item_id, "instance_name": name}])

    async def address_status(request: web.Request) -> web.Response:
        app["address_hits"] += 1
        mode = app["accident"]["mode"]
        if mode == "down":
            return web.Response(status=522, text="error code: 522")
        now = datetime.now(ZoneInfo("Europe/Kyiv"))
        item = {
            "fn_accident_message": "не зареєстровано перерв в електропостачанні",
            "message_type": 0,
            "accident_str": None,
            "accident_id": None,
            "gav_message": "Залучено до ГПВ (черга 4-1).",
            "planned_message": None,
        }
        if mode == "ambiguous":
            item.update(
                fn_accident_message="Увага! За вказаною адресою зареєстровано декілька підключень.", gav_message=""
            )
        if mode in ("accident", "scheduled"):
            start, end = app["accident"]["start"], app["accident"]["end"]
            reason = {
                "accident": "аварійна перерва в електропостачанні",
                "scheduled": "перерва в електропостачанні внаслідок застосування графіку погодинних відключень (ГПВ)",
            }[mode]
            item.update(
                message_type=3,
                accident_id={"accident": 1, "scheduled": 2}[mode],
                accident_str=start.strftime("%d.%m.%Y %H:%M"),
                fn_accident_message=(
                    f"зареєстрована {reason} {start:%d.%m.%Y} р. з {start:%H} годин(и)  "
                    f"{start:%M}  хвилин(и). Очікуваний час закінчення перерви в електропостачанні: "
                    f"{end:%d.%m.%Y} р. о {end:%H}  годин(и)  {end:%M} хвилин(и)."
                ),
            )
        item["accident_date"] = now.strftime("%d.%m.%Y %H:%M")
        return web.json_response([item])

    async def set_accident(request: web.Request) -> web.Response:
        body = await request.json()
        now = datetime.now(ZoneInfo("Europe/Kyiv")).replace(second=0, microsecond=0)
        app["accident"] = {
            "mode": body["mode"],
            "start": now - timedelta(minutes=body.get("ago", 0)),
            "end": now + timedelta(minutes=body.get("minutes", 180)),
        }
        return web.json_response({"ok": True, "mode": body["mode"]})

    async def set_poe(request: web.Request) -> web.Response:
        app["poe_mode"] = (await request.json())["mode"]
        return web.json_response({"ok": True, "poe_mode": app["poe_mode"]})

    async def set_mode(request: web.Request) -> web.Response:
        body = await request.json()
        app["mode"] = body["mode"]
        return web.json_response({"ok": True, "mode": app["mode"]})

    async def set_schedule(request: web.Request) -> web.Response:
        body = await request.json()
        app["schedule"][body.get("group", "default")] = {"today": body.get("today"), "tomorrow": body.get("tomorrow")}
        return web.json_response({"ok": True, "schedule": app["schedule"]})

    async def set_delay(request: web.Request) -> web.Response:
        app["delay"] = float((await request.json())["seconds"])
        return web.json_response({"ok": True, "delay": app["delay"]})

    async def state(request: web.Request) -> web.Response:
        return web.json_response(
            {
                "mode": app["mode"],
                "poe_mode": app["poe_mode"],
                "delay": app["delay"],
                "hits": app["hits"],
                "address_hits": app["address_hits"],
                "schedule": app["schedule"],
            }
        )

    app.router.add_get("/cherga/{group}", cherga)
    app.router.add_post("/customs/newgpv-info.php", poe)
    app.router.add_post("/customs/search-disconnection-cabinet.php", address_search)
    app.router.add_post("/customs/disconnectinforesult-cabinet.php", address_status)
    app.router.add_post("/_test/accident", set_accident)
    app.router.add_post("/_test/poe", set_poe)
    app.router.add_post("/_test/mode", set_mode)
    app.router.add_post("/_test/schedule", set_schedule)
    app.router.add_post("/_test/delay", set_delay)
    app.router.add_get("/_test/state", state)
    return app


if __name__ == "__main__":
    web.run_app(build_app(), host="127.0.0.1", port=int(os.environ.get("POLTAVA_MOCK_PORT", "8798")))
