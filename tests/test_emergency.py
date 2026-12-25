"""Emergency outage monitoring: a real HA core, a fake POE client, frozen time."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from homeassistant.util import dt as dt_util
from pytest_homeassistant_custom_component.common import MockConfigEntry, async_fire_time_changed  # type: ignore[import-untyped]

from custom_components.poltava_poweroff.const import DOMAIN, POWEROFF_GROUP_CONF, signal_emergency
from custom_components.poltava_poweroff.coordinator import PoltavaPowerOffCoordinator
from custom_components.poltava_poweroff.emergency import EmergencyMonitor
from custom_components.poltava_poweroff.poe_address import Accident, Address
from custom_components.poltava_poweroff.sources.base import ScraperError

SENSOR = "binary_sensor.grid_power"
KYIV = ZoneInfo("Europe/Kyiv")
ADDRESS = Address(filial_id="131", city_id="1", street_id="2", house="3")
TODAY = "2026-12-14"
SCHEDULE_MESSAGE = "перерва внаслідок застосування графіку погодинних відключень (ГПВ)"


def _at(hhmm: str, day: str = TODAY) -> datetime:
    return datetime.fromisoformat(f"{day}T{hhmm}").replace(tzinfo=KYIV)


def _accident(end: str | None = "22:09", accident_id: int = 1, message: str = "аварійна перерва") -> Accident:
    return Accident(accident_id, _at("18:01"), _at(end) if end else None, message, "ГПВ", None)


class FakeClient:
    def __init__(self) -> None:
        self.answer: Accident | Exception | None = None
        self.calls: list[Address] = []
        self.gate: asyncio.Event | None = None

    async def status(self, address: Address) -> Accident | None:
        self.calls.append(address)
        answer = self.answer
        if self.gate is not None:
            await self.gate.wait()
        if isinstance(answer, Exception):
            raise answer
        return answer


class Setup:
    """A started monitor with its coordinator, fake client and the events it sent."""

    def __init__(self, hass: HomeAssistant, freezer) -> None:
        self.hass = hass
        self.freezer = freezer
        self.client = FakeClient()
        self.events: list[tuple[str, dict]] = []
        entry = MockConfigEntry(domain=DOMAIN, data={POWEROFF_GROUP_CONF: "4-1"}, entry_id="e1")
        entry.add_to_hass(hass)
        self.coordinator = PoltavaPowerOffCoordinator(hass, entry)
        self.monitor = EmergencyMonitor(hass, self.coordinator, self.client, ADDRESS, SENSOR)  # type: ignore[arg-type]
        self.coordinator.emergency = self.monitor
        self.unsubscribe = async_dispatcher_connect(hass, signal_emergency("e1"), self._on_event)

    @callback
    def _on_event(self, event_type: str, data: dict) -> None:
        self.events.append((event_type, data))

    @property
    def event_types(self) -> list[str]:
        return [event_type for event_type, _ in self.events]

    async def settle(self) -> None:
        await self.hass.async_block_till_done(wait_background_tasks=True)

    async def start(self, power: str | None = "on") -> None:
        if power is not None:
            self.hass.states.async_set(SENSOR, power)
        self.monitor.async_start()
        await self.settle()

    async def power(self, state: str) -> None:
        self.hass.states.async_set(SENSOR, state)
        await self.settle()

    async def advance(self, minutes: int) -> None:
        for _ in range(minutes):
            self.freezer.tick(timedelta(minutes=1))
            async_fire_time_changed(self.hass)
            await self.settle()


@pytest.fixture
async def setup(hass: HomeAssistant, freezer):
    await hass.config.async_set_time_zone("Europe/Kyiv")
    freezer.move_to(_at("19:00:01"))
    made = Setup(hass, freezer)
    yield made
    made.monitor.async_stop()
    made.unsubscribe()


async def test_no_request_while_there_is_power(setup: Setup) -> None:
    await setup.start("on")
    await setup.advance(11)
    assert setup.client.calls == []
    assert setup.monitor.active is False


async def test_request_at_once_then_every_five_minutes(setup: Setup) -> None:
    await setup.start("on")
    await setup.power("off")
    assert setup.client.calls == [ADDRESS]
    assert setup.monitor.active is True
    assert setup.monitor.known is True and setup.monitor.accident is None
    assert setup.monitor.checked_at == dt_util.now()

    await setup.advance(1)
    assert len(setup.client.calls) == 1
    await setup.advance(3)
    assert len(setup.client.calls) == 1
    await setup.advance(1)
    assert len(setup.client.calls) == 2
    await setup.advance(10)
    assert len(setup.client.calls) == 4


async def test_scheduled_outage_is_not_checked_until_it_ends(setup: Setup) -> None:
    setup.coordinator.home.schedule = {TODAY: [(18.0, 20.0)]}
    await setup.start("off")
    await setup.advance(58)  # 19:58
    assert setup.client.calls == []
    assert setup.monitor.active is False

    await setup.advance(3)  # 20:01, still without power
    assert len(setup.client.calls) == 1
    assert setup.monitor.active is True


async def test_record_of_the_schedule_is_no_emergency_while_the_queues_are_switched(setup: Setup) -> None:
    setup.client.answer = _accident(message=SCHEDULE_MESSAGE)
    setup.coordinator.home.schedule = {TODAY: [(18.0, 20.0)]}
    await setup.start("off")
    await setup.advance(65)  # 20:05
    assert setup.client.calls
    assert setup.monitor.known is True and setup.monitor.accident is None
    assert setup.coordinator.queue_attributes(setup.coordinator.home)["emergency_start"] is None

    await setup.power("on")
    assert setup.events == []


async def test_real_accident_during_the_switching_is_told_at_once(setup: Setup) -> None:
    setup.client.answer = _accident()
    setup.coordinator.home.schedule = {TODAY: [(18.0, 20.0)]}
    await setup.start("off")
    await setup.advance(60)  # 20:00
    assert setup.monitor.accident is not None
    assert setup.event_types == ["registered"]


async def test_accident_registered_later_during_the_switching_replaces_the_schedule(setup: Setup) -> None:
    setup.client.answer = _accident(message=SCHEDULE_MESSAGE)
    setup.coordinator.home.schedule = {TODAY: [(18.0, 20.0)]}
    await setup.start("off")
    await setup.advance(62)  # 20:02
    assert setup.events == []
    setup.client.answer = _accident(accident_id=2)
    await setup.advance(4)  # the request of 20:05
    assert setup.event_types == ["registered"]


async def test_record_of_the_schedule_counts_from_the_end_of_the_switching(setup: Setup) -> None:
    setup.client.answer = _accident(message=SCHEDULE_MESSAGE)
    setup.coordinator.home.schedule = {TODAY: [(18.0, 20.0)]}
    await setup.start("off")
    await setup.advance(60)
    setup.client.answer = ScraperError("down")  # no later answer: the record that is known already is used
    await setup.advance(29)  # 20:29
    assert setup.monitor.accident is None and setup.events == []
    await setup.advance(1)  # 20:30
    assert setup.monitor.accident is not None
    assert setup.event_types == ["registered"]


@pytest.mark.parametrize(
    ("schedule", "message", "end", "expected"),
    [
        # The outage was cut short from 21:00 to 19:00, but the record still has the old end and its switching
        ({TODAY: [(18.0, 19.0)]}, SCHEDULE_MESSAGE, "21:30", "2026-12-14T19:00:00+02:00"),
        ({TODAY: [(18.0, 19.0)]}, SCHEDULE_MESSAGE, "19:30", None),  # follows the schedule
        ({TODAY: [(18.0, 19.0)]}, SCHEDULE_MESSAGE, None, None),
        ({TODAY: [(18.0, 19.0)]}, "аварійна перерва", "21:30", None),  # a breakdown has its own time
        ({TODAY: [(14.0, 16.0)]}, SCHEDULE_MESSAGE, "21:30", None),  # another outage: nothing to compare with
    ],
)
async def test_record_that_was_not_updated_with_the_schedule(
    setup: Setup, schedule: dict, message: str, end: str | None, expected: str | None
) -> None:
    setup.freezer.move_to(_at("18:02:00"))
    setup.client.answer = _accident(end=end, message=message)
    setup.coordinator.home.schedule = schedule
    await setup.start("off")
    await setup.advance(90)  # 19:32
    assert setup.monitor.accident is not None
    assert setup.monitor.attributes()["schedule_end"] == expected
    assert setup.coordinator.queue_attributes(setup.coordinator.home)["emergency_schedule_end"] == expected


@pytest.mark.parametrize(("tomorrow", "outdated"), [({}, False), ({"2026-12-15": []}, True)])
async def test_midnight_is_the_end_only_when_the_next_day_is_known(
    setup: Setup, tomorrow: dict, outdated: bool
) -> None:
    setup.client.answer = Accident(1, _at("18:01"), _at("01:30", "2026-12-15"), SCHEDULE_MESSAGE, "ГПВ", None)
    setup.coordinator.home.schedule = {TODAY: [(18.0, 0.0)], **tomorrow}
    setup.monitor.accident = setup.client.answer
    assert (setup.monitor.attributes()["schedule_end"] is not None) is outdated


async def test_announced_overrun_stays_when_the_schedule_is_extended(setup: Setup) -> None:
    setup.client.answer = _accident(message=SCHEDULE_MESSAGE)
    setup.coordinator.home.schedule = {TODAY: [(18.0, 20.0)]}
    await setup.start("off")
    await setup.advance(91)  # 20:31
    setup.coordinator.home.schedule = {TODAY: [(18.0, 21.5)]}
    await setup.advance(10)
    assert setup.monitor.accident is not None
    assert setup.event_types == ["registered"]


async def test_power_lost_long_after_a_scheduled_outage_is_checked_at_once(setup: Setup) -> None:
    setup.coordinator.home.schedule = {TODAY: [(16.0, 18.5)]}  # the switching ended at 19:00
    await setup.start("on")
    await setup.power("off")
    assert len(setup.client.calls) == 1


async def test_switching_off_a_few_minutes_early_is_not_checked(setup: Setup) -> None:
    setup.coordinator.home.schedule = {TODAY: [(19.0 + 10 / 60, 21.0)]}
    await setup.start("on")
    await setup.power("off")
    await setup.advance(30)
    assert setup.client.calls == []


async def test_sixteen_minutes_before_a_scheduled_start_is_checked(setup: Setup) -> None:
    setup.coordinator.home.schedule = {TODAY: [(19.0 + 17 / 60, 21.0)]}
    await setup.start("off")
    assert len(setup.client.calls) == 1
    # a scheduled outage starting later does not end the episode
    await setup.advance(10)
    assert setup.monitor.active is True
    assert len(setup.client.calls) == 3


async def test_tomorrows_outage_after_midnight_counts_as_scheduled(setup: Setup) -> None:
    setup.freezer.move_to(_at("23:50:01"))
    setup.coordinator.home.schedule = {"2026-12-15": [(0.0, 2.0)]}
    await setup.start("off")
    assert setup.client.calls == []


@pytest.mark.parametrize("state", ["unavailable", "unknown"])
async def test_unavailable_sensor_neither_starts_nor_stops(setup: Setup, state: str) -> None:
    await setup.start(state)
    await setup.advance(6)
    assert setup.client.calls == []

    # after an HA restart the sensor turns up later: monitoring starts when it says "off"
    await setup.power("off")
    assert len(setup.client.calls) == 1
    await setup.power(state)
    assert setup.monitor.active is True
    await setup.advance(5)
    assert len(setup.client.calls) == 2


async def test_sensor_that_does_not_exist_yet(setup: Setup) -> None:
    await setup.start(None)
    assert setup.client.calls == []
    await setup.power("off")
    assert len(setup.client.calls) == 1


async def test_power_back_stops_monitoring(setup: Setup) -> None:
    setup.client.answer = _accident()
    await setup.start("off")
    assert setup.event_types == ["registered"]
    assert setup.events[0][1]["start"] == "2026-12-14T18:01:00+02:00"
    assert setup.events[0][1]["expected_end"] == "2026-12-14T22:09:00+02:00"
    assert setup.events[0][1]["return_at"] == "2026-12-14T22:09:00+02:00"
    assert setup.events[0][1]["monitoring"] is True

    await setup.power("on")
    assert setup.monitor.active is False
    assert setup.monitor.accident is None and setup.monitor.return_at() is None
    assert setup.event_types == ["registered", "cleared"]
    cleared = setup.events[1][1]
    assert cleared["monitoring"] is False
    assert cleared["return_at"] is None
    assert cleared["start"] == "2026-12-14T18:01:00+02:00"
    await setup.advance(11)
    assert len(setup.client.calls) == 1


async def test_power_back_without_an_accident_sends_no_event(setup: Setup) -> None:
    await setup.start("off")
    await setup.power("on")
    assert setup.events == []


async def test_events_follow_the_record(setup: Setup) -> None:
    setup.client.answer = _accident()
    await setup.start("off")
    await setup.advance(5)  # the same answer
    setup.client.answer = _accident(end="23:00")
    await setup.advance(5)
    setup.client.answer = _accident(end="23:00", accident_id=2)
    await setup.advance(5)
    setup.client.answer = None
    await setup.advance(5)
    assert setup.event_types == ["registered", "end_changed", "registered", "cleared"]
    assert setup.monitor.active is True and setup.monitor.accident is None


async def test_error_means_unknown(setup: Setup) -> None:
    setup.client.answer = ScraperError("down")
    await setup.start("off")
    assert setup.monitor.active is True
    assert setup.monitor.known is False
    assert setup.monitor.accident is None
    assert setup.monitor.stale is True
    assert setup.events == []

    setup.client.answer = _accident()
    await setup.advance(5)
    assert setup.monitor.known is True and setup.monitor.stale is False


async def test_error_after_an_accident_keeps_it(setup: Setup) -> None:
    setup.client.answer = _accident()
    await setup.start("off")
    checked = setup.monitor.checked_at
    setup.client.answer = ScraperError("down")
    await setup.advance(5)
    assert setup.monitor.accident == _accident()
    assert setup.monitor.known is True
    assert setup.monitor.stale is True
    assert setup.monitor.checked_at == checked
    assert setup.event_types == ["registered"]


async def test_return_is_the_end_of_the_scheduled_outage_covering_the_estimate(setup: Setup) -> None:
    setup.coordinator.home.schedule = {TODAY: [(20.0, 22.5)]}
    setup.client.answer = _accident(end="22:01")
    await setup.start("off")
    assert setup.monitor.return_at() == _at("22:30")
    attributes = setup.coordinator.queue_attributes(setup.coordinator.home)
    assert attributes["emergency_start"] == "2026-12-14T18:01:00+02:00"
    assert attributes["emergency_end"] == "2026-12-14T22:01:00+02:00"
    assert attributes["emergency_return"] == "2026-12-14T22:30:00+02:00"


async def test_contract_attributes(setup: Setup) -> None:
    keys = ("emergency_start", "emergency_end", "emergency_return")
    home = setup.coordinator.home
    await setup.start("on")
    assert [setup.coordinator.queue_attributes(home)[key] for key in keys] == [None, None, None]
    # other queues have no emergency keys: the address is in the home queue
    assert not set(keys) & set(setup.coordinator.queue_attributes(setup.coordinator.queue_state("1-1")))

    setup.client.answer = _accident(end=None)
    await setup.power("off")
    attributes = setup.coordinator.queue_attributes(home)
    assert [attributes[key] for key in keys] == ["2026-12-14T18:01:00+02:00", None, None]


async def test_contract_carries_the_text_of_poe(setup: Setup) -> None:
    home = setup.coordinator.home
    await setup.start("on")
    assert setup.coordinator.queue_attributes(home)["emergency_message"] is None

    setup.client.answer = _accident(message="зареєстрована аварійна перерва")
    await setup.power("off")
    assert setup.coordinator.queue_attributes(home)["emergency_message"] == "зареєстрована аварійна перерва"
    assert "emergency_message" not in setup.coordinator.queue_attributes(setup.coordinator.queue_state("1-1"))


async def test_scheduled_outage_is_told_apart(setup: Setup) -> None:
    home = setup.coordinator.home
    await setup.start("on")
    assert setup.coordinator.queue_attributes(home)["emergency_scheduled"] is None
    assert "emergency_scheduled" not in setup.coordinator.queue_attributes(setup.coordinator.queue_state("1-1"))

    setup.client.answer = _accident()
    await setup.power("off")
    assert setup.coordinator.queue_attributes(home)["emergency_scheduled"] is False
    assert setup.monitor.attributes()["scheduled"] is False

    setup.client.answer = _accident(
        accident_id=2, message="перерва внаслідок застосування графіку погодинних відключень (ГПВ)"
    )
    await setup.power("on")
    await setup.power("off")
    assert setup.coordinator.queue_attributes(home)["emergency_scheduled"] is True
    assert setup.monitor.attributes()["scheduled"] is True


async def test_overdue_estimate(setup: Setup) -> None:
    setup.client.answer = _accident(end="19:03")
    await setup.start("off")
    updates = []
    unsubscribe = setup.coordinator.async_add_listener(lambda: updates.append(setup.monitor.return_at()))
    assert setup.monitor.return_at() == _at("19:03")

    await setup.advance(3)  # the estimate passes: listeners are told without waiting for the next request
    assert updates[-1] is None
    attributes = setup.coordinator.queue_attributes(setup.coordinator.home)
    assert attributes["emergency_end"] == "2026-12-14T19:03:00+02:00"
    assert attributes["emergency_return"] is None

    # a scheduled outage running now still gives a time
    setup.coordinator.home.schedule = {TODAY: [(19.0, 21.0)]}
    assert setup.monitor.return_at() == _at("21:00")
    unsubscribe()
    await setup.coordinator.async_shutdown()


async def test_answer_after_the_power_returned_is_dropped(setup: Setup) -> None:
    setup.client.answer = _accident()
    setup.client.gate = asyncio.Event()
    setup.hass.states.async_set(SENSOR, "off")
    setup.monitor.async_start()
    await setup.hass.async_block_till_done()
    assert len(setup.client.calls) == 1

    setup.hass.states.async_set(SENSOR, "on")
    await setup.hass.async_block_till_done()
    setup.client.gate.set()
    await setup.settle()
    assert setup.monitor.active is False
    assert setup.monitor.accident is None and setup.monitor.known is False
    assert setup.events == []


async def test_flapping_sensor_never_overlaps_requests(setup: Setup) -> None:
    setup.client.answer = _accident()
    gate = setup.client.gate = asyncio.Event()
    setup.hass.states.async_set(SENSOR, "off")
    setup.monitor.async_start()
    await setup.hass.async_block_till_done()
    for state in ("on", "off"):
        setup.hass.states.async_set(SENSOR, state)
        await setup.hass.async_block_till_done()
    assert len(setup.client.calls) == 1  # the first one is still open

    setup.client.gate = None  # the next request answers at once
    setup.client.answer = None
    gate.set()
    await setup.settle()
    assert len(setup.client.calls) == 2  # the new episode asks as soon as the old request is over
    assert setup.monitor.accident is None and setup.monitor.known is True
    assert setup.events == []


async def test_stopped_monitor_does_nothing(setup: Setup) -> None:
    await setup.start("on")
    setup.monitor.async_stop()
    await setup.power("off")
    await setup.advance(6)
    assert setup.client.calls == []


async def _restarted(setup: Setup, power: str) -> None:
    """Stop the monitor and start a new one over the same storage, as an HA restart does."""
    await setup.settle()
    setup.monitor.async_stop()
    setup.monitor = EmergencyMonitor(setup.hass, setup.coordinator, setup.client, ADDRESS, SENSOR)  # type: ignore[arg-type]
    setup.coordinator.emergency = setup.monitor
    await setup.monitor.async_load()
    await setup.start(power)


async def test_restart_does_not_register_the_same_accident_again(setup: Setup) -> None:
    setup.client.answer = _accident()
    await setup.start("off")

    await _restarted(setup, "off")
    assert setup.event_types == ["registered"]

    setup.client.answer = _accident(end="23:00")
    await setup.advance(5)
    assert setup.event_types == ["registered", "end_changed"]


async def test_power_returned_during_a_restart_sends_cleared(setup: Setup) -> None:
    setup.client.answer = _accident()
    await setup.start("off")

    await _restarted(setup, "on")
    assert setup.event_types == ["registered", "cleared"]
    assert setup.events[1][1]["start"] == "2026-12-14T18:01:00+02:00"

    await _restarted(setup, "on")
    assert setup.event_types == ["registered", "cleared"]


async def test_saved_accident_of_another_address_is_ignored(setup: Setup) -> None:
    setup.client.answer = _accident()
    await setup.start("off")
    await setup.settle()
    setup.monitor.async_stop()

    other = Address(filial_id="131", city_id="1", street_id="2", house="5")
    setup.monitor = EmergencyMonitor(setup.hass, setup.coordinator, setup.client, other, SENSOR)  # type: ignore[arg-type]
    await setup.monitor.async_load()
    await setup.start("on")
    assert setup.event_types == ["registered"]


@pytest.mark.parametrize("stored", [{}, {"address": ["131", "1", "2", "3"], "accident": {"junk": 1}}])
async def test_unreadable_storage_does_not_break_the_start(setup: Setup, hass_storage, stored: dict) -> None:
    hass_storage[f"{DOMAIN}.e1.emergency"] = {"version": 1, "key": f"{DOMAIN}.e1.emergency", "data": stored}
    await setup.monitor.async_load()
    await setup.start("on")
    assert setup.event_types == []


async def test_outage_older_than_the_scheduled_one_is_checked(setup: Setup) -> None:
    # off since 18:08, the queue is due off at 20:00; the monitor starts 14 minutes before that
    setup.coordinator.home.schedule = {TODAY: [(20.0, 22.5)]}
    setup.freezer.move_to(_at("18:08:00"))
    setup.hass.states.async_set(SENSOR, "off")
    setup.freezer.move_to(_at("19:46:00"))
    await setup.start(None)
    assert len(setup.client.calls) == 1

    setup.freezer.move_to(_at("20:30:00"))
    async_fire_time_changed(setup.hass)
    await setup.settle()
    assert setup.monitor.active is True


async def test_power_off_through_two_scheduled_outages_in_a_row_is_not_checked(setup: Setup) -> None:
    setup.coordinator.home.schedule = {TODAY: [(14.0, 18.0), (18.25, 20.0)]}
    setup.freezer.move_to(_at("14:02:00"))
    setup.hass.states.async_set(SENSOR, "off")
    setup.freezer.move_to(_at("19:00:01"))
    await setup.start(None)
    assert setup.client.calls == []

    await setup.advance(60)  # past 20:00, still without power
    assert len(setup.client.calls) == 1
