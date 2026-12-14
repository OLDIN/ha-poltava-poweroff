"""The monitor after a Home Assistant restart: the recorder tells when the power really went off."""

# ruff: noqa: F811 - the imported fixture is "redefined" by the test arguments
from __future__ import annotations

import pytest
from pytest_homeassistant_custom_component.components.recorder.common import (  # type: ignore[import-untyped]
    async_wait_recording_done,
)
from test_emergency import SENSOR, TODAY, Setup, _at, setup  # noqa: F401 - `setup` is a fixture


@pytest.fixture(autouse=True)
def auto_enable_custom_integrations(recorder_mock, enable_custom_integrations):
    """Overrides conftest: the recorder has to be set up before `hass` is."""
    yield


async def test_history_tells_when_the_power_went_off(setup: Setup) -> None:
    # after an HA restart the sensor's last change is the restart itself
    setup.coordinator.home.schedule = {TODAY: [(20.0, 22.5)]}
    for moment, state in (("18:00:00", "on"), ("18:08:00", "off"), ("19:43:00", "unavailable"), ("19:46:00", "off")):
        setup.freezer.move_to(_at(moment))
        setup.hass.states.async_set(SENSOR, state)
    await async_wait_recording_done(setup.hass)

    await setup.monitor.async_load()
    await setup.start(None)
    assert len(setup.client.calls) == 1


async def test_outage_that_began_with_the_scheduled_one_is_not_checked_after_a_restart(setup: Setup) -> None:
    setup.coordinator.home.schedule = {TODAY: [(19.0, 21.0)]}
    for moment, state in (("18:00:00", "on"), ("18:50:00", "off"), ("19:30:00", "unavailable"), ("19:33:00", "off")):
        setup.freezer.move_to(_at(moment))
        setup.hass.states.async_set(SENSOR, state)
    await async_wait_recording_done(setup.hass)

    await setup.monitor.async_load()
    await setup.start(None)
    assert setup.client.calls == []
