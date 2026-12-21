"""POE address client: lookups and the emergency outage status (HTTP layer mocked, public fixtures)."""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from unittest.mock import MagicMock, patch
from zoneinfo import ZoneInfo

import pytest

from custom_components.poltava_poweroff.poe_address import (
    FILIALS,
    Accident,
    Address,
    AmbiguousAddress,
    PoeAddressClient,
    parse_status,
)
from custom_components.poltava_poweroff.sources.base import ScraperError

FIXTURES = Path(__file__).parent / "fixtures"
CREATE_SCRAPER = "custom_components.poltava_poweroff.poe_address.cloudscraper.create_scraper"
KYIV = ZoneInfo("Europe/Kyiv")
ADDRESS = Address(filial_id="131", city_id="1", street_id="2", house="3А")


def _fixture(name: str) -> list[dict]:
    return json.loads((FIXTURES / f"poe_address_{name}.json").read_text(encoding="utf-8"))


def _scraper(body: str, status_code: int = 200) -> MagicMock:
    scraper = MagicMock()
    scraper.post.return_value = MagicMock(status_code=status_code, text=body)
    return scraper


def test_accident() -> None:
    accident = parse_status(_fixture("accident"))
    assert isinstance(accident, Accident)
    assert accident.accident_id == 3746416
    assert accident.start == datetime(2026, 12, 14, 18, 1, tzinfo=KYIV)
    assert accident.start.isoformat() == "2026-12-14T18:01:00+02:00"
    assert accident.expected_end == datetime(2026, 12, 14, 22, 9, tzinfo=KYIV)
    assert "аварійна перерва" in accident.message
    assert "  " not in accident.message
    assert "ГАВ" in accident.queue_info
    assert accident.planned_message is None


def test_real_accident_is_not_scheduled() -> None:
    # "ГПВ" in the queue info only says which queues the address is in
    assert parse_status(_fixture("accident")).scheduled is False


def test_scheduled_outage_registered_as_an_accident() -> None:
    message = (
        "зареєстрована перерва в електропостачанні внаслідок застосування графіку погодинних відключень (ГПВ) "
        "21.12.2026 р. з 15 годин(и) 00 хвилин(и). Очікуваний час закінчення перерви в електропостачанні: "
        "21.12.2026 р. о 19 годин(и) 00 хвилин(и)."
    )
    record = {**_fixture("accident")[0], "fn_accident_message": message, "accident_str": "21.12.2026 15:00"}
    accident = parse_status([record])
    assert accident.scheduled is True
    assert accident.expected_end == datetime(2026, 12, 21, 19, 0, tzinfo=KYIV)


def test_no_outage() -> None:
    assert parse_status(_fixture("no-outage")) is None


def test_several_connections_at_the_address() -> None:
    with pytest.raises(AmbiguousAddress):
        parse_status(_fixture("multi"))
    assert issubclass(AmbiguousAddress, ScraperError)


def test_accident_without_an_estimate() -> None:
    payload = _fixture("accident")
    payload[0]["fn_accident_message"] = payload[0]["fn_accident_message"].split("Очікуваний")[0]
    accident = parse_status(payload)
    assert accident is not None
    assert accident.expected_end is None
    assert accident.start == datetime(2026, 12, 14, 18, 1, tzinfo=KYIV)


@pytest.mark.parametrize(
    "payload",
    [
        [],
        {},
        ["text"],
        [{"fn_accident_message": "Сервіс тимчасово недоступний", "accident_id": None}],
        [{"accident_id": None}],
        # an accident without a start time is not an accident we can show
        [{"fn_accident_message": "зареєстрована аварійна перерва", "accident_id": 1, "accident_str": None}],
    ],
)
def test_unexpected_answers(payload) -> None:
    with pytest.raises(ScraperError):
        parse_status(payload)


async def test_status_request() -> None:
    scraper = _scraper(json.dumps(_fixture("accident")))
    with patch(CREATE_SCRAPER, return_value=scraper):
        accident = await PoeAddressClient().status(ADDRESS)
    assert accident is not None and accident.accident_id == 3746416
    args, kwargs = scraper.post.call_args
    assert args[0] == "https://www.poe.pl.ua/customs/disconnectinforesult-cabinet.php"
    assert json.loads(kwargs["data"]["disconn"]) == {"cityid": "1", "streerid": "2", "house": "3А"}
    assert "3А" in kwargs["data"]["disconn"]  # raw UTF-8, as the site's own JSON.stringify sends it
    assert kwargs["headers"]["X-Requested-With"] == "XMLHttpRequest"
    assert kwargs["headers"]["Referer"] == "https://www.poe.pl.ua/"
    assert kwargs["timeout"]


async def test_lookups() -> None:
    scraper = _scraper(json.dumps([{"instance_id": 7, "instance_name": "Тестова"}]))
    client = PoeAddressClient()
    with patch(CREATE_SCRAPER, return_value=scraper):
        assert await client.cities("131") == [("7", "Тестова")]
        assert await client.streets("131", "1") == [("7", "Тестова")]
        assert await client.houses("131", "1", "2") == [("7", "Тестова")]
    sent = [json.loads(call.kwargs["data"]["disconn"]) for call in scraper.post.call_args_list]
    assert sent == [
        {"operation_type": "city", "filial_id": "131"},
        {"operation_type": "street", "filial_id": "131", "city_id": "1"},
        {"operation_type": "building", "filial_id": "131", "city_id": "1", "street_id": "2"},
    ]
    assert scraper.post.call_args.args[0] == "https://www.poe.pl.ua/customs/search-disconnection-cabinet.php"


@pytest.mark.parametrize(("body", "status_code"), [("<html>blocked</html>", 200), ("[]", 500), ("", 200)])
async def test_bad_http_answers(body: str, status_code: int) -> None:
    with patch(CREATE_SCRAPER, return_value=_scraper(body, status_code)):
        with pytest.raises(ScraperError):
            await PoeAddressClient().status(ADDRESS)
        with pytest.raises(ScraperError):
            await PoeAddressClient().cities("131")


async def test_lookup_of_an_unexpected_shape() -> None:
    with patch(CREATE_SCRAPER, return_value=_scraper(json.dumps([{"name": "x"}]))):
        with pytest.raises(ScraperError):
            await PoeAddressClient().cities("131")


async def test_network_error_does_not_log_the_address(caplog) -> None:
    scraper = MagicMock()
    scraper.post.side_effect = OSError("cityid=1 house=3")
    caplog.set_level("DEBUG")
    with patch(CREATE_SCRAPER, return_value=scraper):
        with pytest.raises(ScraperError):
            await PoeAddressClient().status(ADDRESS)
    assert "house" not in caplog.text


def test_districts() -> None:
    assert len(FILIALS) == 28
    assert FILIALS["102"] == "Великокохнівська дільниця"
    assert FILIALS["131"] == "Полтавська дільниця районних електромереж"
    assert FILIALS["129"] == "Шишацька дільниця"
