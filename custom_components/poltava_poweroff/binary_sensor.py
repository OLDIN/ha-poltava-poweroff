"""Binary sensor "emergency outage": an accident is registered at the home address.

on = registered, off = none (or there is power / a scheduled outage, so nothing is watched),
unknown = watched, but POE has not said whether there is one. Exists only when the entry's options
have a power sensor and an address.
"""

from __future__ import annotations

from typing import Any

from homeassistant.components.binary_sensor import BinarySensorDeviceClass, BinarySensorEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .coordinator import PoltavaPowerOffCoordinator
from .emergency import EmergencyMonitor


async def async_setup_entry(
    hass: HomeAssistant,
    config_entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    """Set up the emergency outage sensor."""
    coordinator: PoltavaPowerOffCoordinator = config_entry.runtime_data
    if coordinator.emergency is not None:
        async_add_entities([PoltavaEmergencySensor(coordinator, coordinator.emergency)])


class PoltavaEmergencySensor(CoordinatorEntity[PoltavaPowerOffCoordinator], BinarySensorEntity):
    """The emergency outage at the home address."""

    _attr_device_class = BinarySensorDeviceClass.PROBLEM
    _attr_name = "Poweroff emergency"
    _attr_translation_key = "emergency"

    def __init__(self, coordinator: PoltavaPowerOffCoordinator, monitor: EmergencyMonitor) -> None:
        super().__init__(coordinator)
        self._monitor = monitor
        self._attr_unique_id = f"{coordinator.config_entry.entry_id}-emergency"

    @property
    def available(self) -> bool:
        return True  # does not depend on whether the schedule could be fetched

    @property
    def is_on(self) -> bool | None:
        if not self._monitor.active:
            return False
        if self._monitor.accident:
            return True
        # "no accident" only when the latest request said so
        return False if self._monitor.known and not self._monitor.stale else None

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        return self._monitor.attributes()
