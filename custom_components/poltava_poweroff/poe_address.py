"""Emergency outages by address from the official Poltavaoblenergo site (poe.pl.ua).

The page "search for an outage by address" posts one form field ``disconn`` holding JSON:

    POST /customs/search-disconnection-cabinet.php    cities, streets and houses of a district
    POST /customs/disconnectinforesult-cabinet.php    what is registered for one house

The address is personal data: nothing here logs a request, an answer or an exception text.
"""

from __future__ import annotations

import asyncio
import html
import json
import logging
import os
import re
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

import cloudscraper  # type: ignore[import-untyped]

from .sources.base import ScraperError

LOGGER = logging.getLogger(__name__)

# Can be overridden via an environment variable (dev/e2e against a mock server)
BASE = os.environ.get("POLTAVA_POWEROFF_POE_ADDRESS_URL", "https://www.poe.pl.ua/customs")
LOOKUP_SCRIPT = "search-disconnection-cabinet.php"
STATUS_SCRIPT = "disconnectinforesult-cabinet.php"
HEADERS = {"Referer": "https://www.poe.pl.ua/", "X-Requested-With": "XMLHttpRequest", "Cache-Control": "no-cache"}
REQUEST_TIMEOUT = 30  # seconds
KYIV = ZoneInfo("Europe/Kyiv")

# District ids as listed in the site's "Оберіть філію або дільницю" dropdown, in the site's order
FILIALS: dict[str, str] = {
    "102": "Великокохнівська дільниця",
    "103": "Гадяцька дільниця",
    "104": "Глобинська дільниця",
    "112": "Горішньоплавнівська дільниця",
    "105": "Гребінківська дільниця",
    "106": "Диканська дільниця",
    "108": "Зінківська дільниця",
    "109": "Карлівська дільниця",
    "110": "Кобеляцька дільниця",
    "111": "Козельщинська дільниця",
    "113": "Котелевська дільниця",
    "114": "Красногорівська дільниця",
    "115": "Кременцуцька об’єднана філія",
    "116": "Лохвицька дільниця",
    "117": "Лубенська об’єднана філія",
    "118": "Машівська дільниця",
    "119": "Миргородська об’єднана філія",
    "120": "Новосанжарська дільниця",
    "121": "Оржицька дільниця",
    "122": "Пирятинська дільниця",
    "131": "Полтавська дільниця районних електромереж",
    "123": "Полтавська об’єднана філія",
    "124": "Решетилівська дільниця",
    "125": "Семенівська дільниця",
    "126": "Хорольська дільниця",
    "127": "Чорнухинська дільниця",
    "128": "Чутівська дільниця",
    "129": "Шишацька дільниця",
}

_AMBIGUOUS = re.compile(r"декілька\s+підключень", re.IGNORECASE)
_NOTHING = re.compile(r"не\s+зареєстровано\s+перерв", re.IGNORECASE)
# POE registers an outage of the hourly schedule (ГПВ) as an accident too, e.g. when it runs past the schedule
_SCHEDULED = re.compile(r"\(ГПВ\)|графік\w*\s+погодинних\s+відключень", re.IGNORECASE)
# "Очікуваний час закінчення перерви в електропостачанні: 14.12.2026 р. о 22  годин(и)  09 хвилин(и)."
_EXPECTED_END = re.compile(
    r"Очікуваний\s+час\s+закінчення[^:]*:\s*(\d{1,2}\.\d{1,2}\.\d{4})\s*р\.\s*о\s*"
    r"(\d{1,2})\s*годин\(и\)\s*(\d{1,2})\s*хвилин"
)


@dataclass(frozen=True)
class Address:
    filial_id: str
    city_id: str
    street_id: str
    house: str  # the house number as text: the status request wants the name, not an id


@dataclass(frozen=True)
class Accident:
    """A registered emergency outage."""

    accident_id: int
    start: datetime
    expected_end: datetime | None  # None = POE gave no estimate
    message: str
    queue_info: str
    planned_message: str | None

    @property
    def scheduled(self) -> bool:
        """The outage of the hourly schedule, not a breakdown (judged by the message, not the queue info)."""
        return bool(_SCHEDULED.search(self.message))


class AmbiguousAddress(ScraperError):
    """Several connections are registered at the address: POE answers nothing about any of them."""


def _text(value: Any) -> str:
    """An HTML fragment of the answer as one line of plain text."""
    text = re.sub(r"<[^>]*>", " ", str(value or ""))
    return " ".join(html.unescape(text).split())


def _expected_end(message: str) -> datetime | None:
    match = _EXPECTED_END.search(message)
    if not match:
        return None
    day, hours, minutes = match.groups()
    try:
        midnight = datetime.strptime(day, "%d.%m.%Y").replace(tzinfo=KYIV)
    except ValueError:
        return None
    return midnight + timedelta(hours=int(hours), minutes=int(minutes))


def parse_status(payload: Any) -> Accident | None:
    """The accident in a status answer; None only when POE says that there is none."""
    if not isinstance(payload, list) or not payload or not isinstance(payload[0], dict):
        raise ScraperError("poe.pl.ua повернув неочікувану відповідь")
    record = payload[0]
    message = _text(record.get("fn_accident_message"))
    accident_id = record.get("accident_id")
    if accident_id is None:
        if _AMBIGUOUS.search(message):
            raise AmbiguousAddress("За цією адресою зареєстровано декілька підключень")
        if _NOTHING.search(message):
            return None
        raise ScraperError("poe.pl.ua повернув неочікувану відповідь")
    try:
        # "accident_date" is the time of the request, not of the accident
        start = datetime.strptime(str(record.get("accident_str")).strip(), "%d.%m.%Y %H:%M").replace(tzinfo=KYIV)
        number = int(accident_id)
    except (TypeError, ValueError) as err:
        raise ScraperError("poe.pl.ua повернув неочікувану відповідь") from err
    return Accident(
        accident_id=number,
        start=start,
        expected_end=_expected_end(message),
        message=message,
        queue_info=_text(record.get("gav_message")),
        planned_message=_text(record.get("planned_message")) or None,
    )


class PoeAddressClient:
    """The address search of poe.pl.ua: lookups for the options flow and the outage status."""

    def __init__(self) -> None:
        self.scraper: Any = None

    async def _post(self, script: str, form: dict[str, str]) -> Any:
        """The decoded JSON answer to one request."""
        if self.scraper is None:
            self.scraper = await asyncio.to_thread(  # type: ignore[func-returns-value]
                cloudscraper.create_scraper, browser={"browser": "chrome", "platform": "windows", "desktop": True}
            )
        try:
            response = await asyncio.to_thread(
                self.scraper.post,
                f"{BASE.rstrip('/')}/{script}",
                data={"disconn": json.dumps(form, ensure_ascii=False)},
                headers=HEADERS,
                timeout=REQUEST_TIMEOUT,
            )
        except Exception as err:  # network, DNS, timeout, cloudscraper challenge
            LOGGER.debug("Request to %s failed: %s", script, type(err).__name__)
            raise ScraperError("Не вдалося з'єднатися з poe.pl.ua") from err
        status = getattr(response, "status_code", None)
        if status != 200:
            LOGGER.debug("%s returned HTTP %s", script, status)
            raise ScraperError(f"Сайт Полтаваобленерго відповів помилкою HTTP {status}")
        try:
            return json.loads((response.text or "").lstrip("﻿"))
        except ValueError as err:
            LOGGER.debug("%s returned something that is not JSON", script)
            raise ScraperError("poe.pl.ua повернув неочікувану відповідь") from err

    async def _lookup(self, **form: str) -> list[tuple[str, str]]:
        payload = await self._post(LOOKUP_SCRIPT, form)
        try:
            return [(str(item["instance_id"]), str(item["instance_name"]).strip()) for item in payload]
        except (KeyError, TypeError) as err:
            raise ScraperError("poe.pl.ua повернув неочікувану відповідь") from err

    async def cities(self, filial_id: str) -> list[tuple[str, str]]:
        return await self._lookup(operation_type="city", filial_id=filial_id)

    async def streets(self, filial_id: str, city_id: str) -> list[tuple[str, str]]:
        return await self._lookup(operation_type="street", filial_id=filial_id, city_id=city_id)

    async def houses(self, filial_id: str, city_id: str, street_id: str) -> list[tuple[str, str]]:
        return await self._lookup(operation_type="building", filial_id=filial_id, city_id=city_id, street_id=street_id)

    async def status(self, address: Address) -> Accident | None:
        form = {"cityid": address.city_id, "streerid": address.street_id, "house": address.house}  # sic: "streerid"
        return parse_status(await self._post(STATUS_SCRIPT, form))
