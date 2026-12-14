"""Options flow and entities of the emergency outage lookup, in a real HA core (POE and schedule mocked)."""

from __future__ import annotations

from contextlib import ExitStack
from datetime import datetime
from unittest.mock import AsyncMock, patch
from zoneinfo import ZoneInfo

import pytest
from homeassistant.core import HomeAssistant, State
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.helpers import entity_registry as er
from pytest_homeassistant_custom_component.common import MockConfigEntry  # type: ignore[import-untyped]

from custom_components.poltava_poweroff.const import DOMAIN, POWEROFF_GROUP_CONF
from custom_components.poltava_poweroff.poe_address import Accident, Address, AmbiguousAddress
from custom_components.poltava_poweroff.sources.base import ScraperError

SENSOR = "binary_sensor.grid_power"
CLIENT = "custom_components.poltava_poweroff.poe_address.PoeAddressClient"
SCHEDULE = "custom_components.poltava_poweroff.sources.energy_ua.EnergyUaScrapper"
OPTIONS = {"power_entity": SENSOR, "filial_id": "131", "city_id": "1", "street_id": "2", "house": "3А"}
ADDRESS = Address(filial_id="131", city_id="1", street_id="2", house="3А")
BINARY = "binary_sensor.poweroff_emergency"
EVENT = "event.poweroff_emergency"
ACCIDENT = Accident(
    7,
    datetime(2026, 12, 14, 18, 1, tzinfo=ZoneInfo("Europe/Kyiv")),
    None,
    "аварійна перерва",
    "ГПВ",
    None,
)


@pytest.fixture
def poe():
    """The POE address client; the tests change the answers of the returned mocks."""
    mocks = {
        "cities": AsyncMock(return_value=[("1", "Тестове")]),
        "streets": AsyncMock(return_value=[("2", "Тестова")]),
        "houses": AsyncMock(return_value=[("10", "3А"), ("11", "5")]),
        "status": AsyncMock(return_value=None),
    }
    with ExitStack() as stack:
        for name, mock in mocks.items():
            stack.enter_context(patch(f"{CLIENT}.{name}", mock))
        stack.enter_context(patch(f"{SCHEDULE}.get_power_off_periods", AsyncMock(return_value=([], []))))
        stack.enter_context(patch(f"{SCHEDULE}.validate", AsyncMock(return_value=True)))
        yield mocks


async def _setup(hass: HomeAssistant, options: dict | None = None) -> MockConfigEntry:
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"source": "poltava", POWEROFF_GROUP_CONF: "4-1"},
        options=options or {},
        unique_id="poltava:4-1",
        version=2,
    )
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await _settle(hass)
    return entry


def _state(hass: HomeAssistant, entity_id: str) -> State:
    state = hass.states.get(entity_id)
    assert state is not None
    return state


async def _settle(hass: HomeAssistant) -> None:
    await hass.async_block_till_done(wait_background_tasks=True)


async def _submit(hass: HomeAssistant, result, user_input: dict):
    result = await hass.config_entries.options.async_configure(result["flow_id"], user_input)
    await _settle(hass)
    return result


async def _to_house_step(hass: HomeAssistant, entry: MockConfigEntry):
    result = await hass.config_entries.options.async_init(entry.entry_id)
    assert result["type"] is FlowResultType.FORM and result["step_id"] == "init"
    result = await _submit(hass, result, {"power_entity": SENSOR, "filial_id": "131"})
    assert result["step_id"] == "city"
    result = await _submit(hass, result, {"city_id": "Тестове"})
    assert result["step_id"] == "street"
    result = await _submit(hass, result, {"street_id": "Тестова"})
    assert result["step_id"] == "house"
    return result


def _selector(result, key: str):
    return next(value for marker, value in result["data_schema"].schema.items() if marker == key)


async def test_options_flow_stores_the_address(hass: HomeAssistant, poe) -> None:
    entry = await _setup(hass)
    result = await _to_house_step(hass, entry)
    config = _selector(result, "house").config
    # custom_value makes the frontend render a searchable picker; the house is stored by its number
    assert config["custom_value"] is True
    assert config["options"] == [{"value": "3А", "label": "3А"}, {"value": "5", "label": "5"}]

    result = await _submit(hass, result, {"house": "3А"})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert entry.options == OPTIONS
    poe["streets"].assert_awaited_once_with("131", "1")
    poe["houses"].assert_awaited_once_with("131", "1", "2")
    # saving the options reloads the entry, so the entities appear at once
    assert hass.states.get(BINARY) is not None
    assert hass.states.get(EVENT) is not None


async def test_the_picker_shows_names_not_ids(hass: HomeAssistant, poe) -> None:
    """With custom_value the frontend prints the value itself, so the value has to be the name."""
    entry = await _setup(hass, options=OPTIONS)
    poe["streets"].return_value = [("2", "Тестова"), ("3", "Тестова"), ("4", "Інша")]
    result = await hass.config_entries.options.async_init(entry.entry_id)
    result = await _submit(hass, result, {"power_entity": SENSOR, "filial_id": "131"})
    result = await _submit(hass, result, {"city_id": "Тестове"})

    ((marker, selector),) = result["data_schema"].schema.items()
    assert [o["value"] for o in selector.config["options"]] == ["Тестова", "Тестова (3)", "Інша"]
    assert marker.description == {"suggested_value": "Тестова"}  # the stored id "2", shown by name


async def test_options_flow_rejects_a_value_that_is_not_in_the_list(hass: HomeAssistant, poe) -> None:
    entry = await _setup(hass)
    result = await _to_house_step(hass, entry)
    result = await _submit(hass, result, {"house": "999"})
    assert result["step_id"] == "house"
    assert result["errors"] == {"base": "not_in_list"}
    poe["status"].assert_not_awaited()


@pytest.mark.parametrize(
    ("error", "key"), [(AmbiguousAddress("x"), "ambiguous_address"), (ScraperError("x"), "cannot_connect")]
)
async def test_options_flow_checks_the_address(hass: HomeAssistant, poe, error, key) -> None:
    entry = await _setup(hass)
    result = await _to_house_step(hass, entry)
    poe["status"].side_effect = error
    result = await _submit(hass, result, {"house": "3А"})
    assert result["step_id"] == "house"
    assert result["errors"] == {"base": key}
    assert entry.options == {}
    poe["status"].assert_awaited_once_with(ADDRESS)


async def test_options_flow_retries_a_failed_lookup(hass: HomeAssistant, poe) -> None:
    entry = await _setup(hass)
    poe["cities"].side_effect = ScraperError("down")
    result = await hass.config_entries.options.async_init(entry.entry_id)
    result = await _submit(hass, result, {"power_entity": SENSOR, "filial_id": "131"})
    assert result["step_id"] == "city"
    assert result["errors"] == {"base": "cannot_connect"}

    poe["cities"].side_effect = None
    result = await _submit(hass, result, {})
    assert result["step_id"] == "city" and not result["errors"]
    result = await _submit(hass, result, {"city_id": "Тестове"})
    assert result["step_id"] == "street"


async def test_options_flow_says_when_the_site_has_no_choices(hass: HomeAssistant, poe) -> None:
    entry = await _setup(hass)
    poe["cities"].return_value = []
    result = await hass.config_entries.options.async_init(entry.entry_id)
    result = await _submit(hass, result, {"power_entity": SENSOR, "filial_id": "131"})
    assert result["step_id"] == "city"
    assert result["errors"] == {"base": "nothing_found"}

    poe["cities"].return_value = [("1", "Тестове")]
    result = await _submit(hass, result, {})
    assert result["step_id"] == "city" and not result["errors"]


@pytest.mark.parametrize("user_input", [{"filial_id": "131"}, {"power_entity": SENSOR}, {}])
async def test_options_flow_without_sensor_or_district_turns_it_off(hass: HomeAssistant, poe, user_input) -> None:
    hass.states.async_set(SENSOR, "on")
    entry = await _setup(hass, OPTIONS)
    assert hass.states.get(BINARY) is not None

    result = await hass.config_entries.options.async_init(entry.entry_id)
    result = await _submit(hass, result, user_input)
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert entry.options == {}
    assert entry.runtime_data.emergency is None
    assert hass.states.get(BINARY) is None
    assert hass.states.get(EVENT) is None
    assert er.async_get(hass).async_get(BINARY) is None


async def test_nothing_without_options(hass: HomeAssistant, poe) -> None:
    hass.states.async_set(SENSOR, "off")
    entry = await _setup(hass, {"power_entity": SENSOR})
    assert entry.runtime_data.emergency is None
    assert hass.states.get(BINARY) is None
    assert hass.states.get(EVENT) is None
    assert "emergency_start" not in _state(hass, "sensor.power_state").attributes
    poe["status"].assert_not_awaited()


async def test_entities_follow_the_monitor(hass: HomeAssistant, poe) -> None:
    hass.states.async_set(SENSOR, "on")
    await _setup(hass, OPTIONS)
    state = _state(hass, BINARY)
    assert state.state == "off"
    assert state.attributes["device_class"] == "problem"
    assert state.attributes["monitoring"] is False
    assert _state(hass, EVENT).state == "unknown"
    assert _state(hass, EVENT).attributes["event_types"] == ["registered", "end_changed", "cleared"]
    assert _state(hass, "sensor.power_state").attributes["emergency_start"] is None

    poe["status"].return_value = ACCIDENT
    hass.states.async_set(SENSOR, "off")
    await _settle(hass)
    state = _state(hass, BINARY)
    assert state.state == "on"
    assert state.attributes["start"] == "2026-12-14T18:01:00+02:00"
    assert state.attributes["expected_end"] is None
    assert state.attributes["return_at"] is None
    assert state.attributes["message"] == "аварійна перерва"
    assert state.attributes["queue_info"] == "ГПВ"
    assert state.attributes["planned_message"] is None
    assert state.attributes["monitoring"] is True
    assert state.attributes["last_checked"] is not None
    assert state.attributes["data_stale"] is False
    event = _state(hass, EVENT)
    assert event.attributes["event_type"] == "registered"
    assert event.attributes["start"] == "2026-12-14T18:01:00+02:00"
    assert _state(hass, "sensor.power_state").attributes["emergency_start"] == "2026-12-14T18:01:00+02:00"

    hass.states.async_set(SENSOR, "on")
    await _settle(hass)
    assert _state(hass, BINARY).state == "off"
    assert _state(hass, EVENT).attributes["event_type"] == "cleared"
    assert _state(hass, "sensor.power_state").attributes["emergency_start"] is None


async def test_unknown_while_poe_does_not_answer(hass: HomeAssistant, poe) -> None:
    hass.states.async_set(SENSOR, "off")
    poe["status"].side_effect = ScraperError("down")
    entry = await _setup(hass, OPTIONS)
    assert _state(hass, BINARY).state == "unknown"
    assert _state(hass, BINARY).attributes["data_stale"] is True

    # "no accident" is only shown while the latest request says so
    monitor = entry.runtime_data.emergency
    monitor.known, monitor.stale = True, True
    entry.runtime_data.async_update_listeners()
    assert _state(hass, BINARY).state == "unknown"


async def test_reconfigure_keeps_the_options_and_one_monitor(hass: HomeAssistant, poe) -> None:
    hass.states.async_set(SENSOR, "off")
    entry = await _setup(hass, OPTIONS)
    old = entry.runtime_data.emergency
    assert poe["status"].await_count == 1

    result = await entry.start_reconfigure_flow(hass)
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {"source": "poltava_energy_ua"})
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {POWEROFF_GROUP_CONF: "2-1"})
    await _settle(hass)

    assert result["reason"] == "reconfigure_successful"
    assert entry.options == OPTIONS
    assert entry.runtime_data.emergency is not old
    assert old.active is False
    assert poe["status"].await_count == 2  # one request of the new monitor, none of the old one

    hass.states.async_set(SENSOR, "on")
    await _settle(hass)
    hass.states.async_set(SENSOR, "off")
    await _settle(hass)
    assert poe["status"].await_count == 3


async def test_unload_stops_the_monitor(hass: HomeAssistant, poe) -> None:
    hass.states.async_set(SENSOR, "on")
    entry = await _setup(hass, OPTIONS)
    assert await hass.config_entries.async_unload(entry.entry_id)
    hass.states.async_set(SENSOR, "off")
    await _settle(hass)
    poe["status"].assert_not_awaited()
