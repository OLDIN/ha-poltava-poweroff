"""The Poltava Power Offline integration."""

from __future__ import annotations

import json
import logging
from datetime import datetime
from pathlib import Path

import voluptuous as vol
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant, ServiceCall, SupportsResponse, callback
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.event import async_track_time_change

from .const import (
    CONF_CITY_ID,
    CONF_FILIAL_ID,
    CONF_HOUSE,
    CONF_POWER_ENTITY,
    CONF_STREET_ID,
    DOMAIN,
    EMERGENCY_OPTIONS,
)
from .coordinator import PoltavaPowerOffCoordinator
from .emergency import EmergencyMonitor
from .poe_address import Address, PoeAddressClient

PLATFORMS: list[Platform] = [
    Platform.BINARY_SENSOR,
    Platform.CALENDAR,
    Platform.EVENT,
    Platform.SELECT,
    Platform.SENSOR,
]
_LOGGER = logging.getLogger(__name__)

# Configured from the UI only (config entries); there is no YAML configuration
CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)

SERVICE_REFRESH = "refresh"
SERVICE_SCHEMA: vol.Schema = vol.Schema({})
SERVICE_GET_QUEUE = "get_queue_schedule"
GET_QUEUE_SCHEMA: vol.Schema = vol.Schema({vol.Required("queue"): cv.string, vol.Optional("entity_id"): cv.entity_id})

# Not under /local/: HA answers a 404 there with a 31-day Cache-Control, so a card requested while HA
# was still starting stayed "missing" in browser and proxy (Cloudflare) caches for a month.
CARD_URL_BASE = "/poltava_poweroff_static"
# Still served for resources added by hand (YAML mode); storage-mode resources are moved automatically
LEGACY_CARD_URL_BASE = "/local/poltava_poweroff"
CARD_FILE = "poweroff-timeline-card.js"


def _integration_version() -> str:
    try:
        return json.loads((Path(__file__).parent / "manifest.json").read_text(encoding="utf-8"))["version"]
    except Exception:  # noqa: BLE001
        return "0"


async def async_setup(hass: HomeAssistant, config: dict) -> bool:
    """Set up the component."""
    from homeassistant.components.http import StaticPathConfig

    www_path = str(Path(__file__).parent / "www")
    try:
        await hass.http.async_register_static_paths(
            [StaticPathConfig(base, www_path, False) for base in (CARD_URL_BASE, LEGACY_CARD_URL_BASE)]
        )
        version = await hass.async_add_executor_job(_integration_version)
        await _async_register_card_resource(hass, f"{CARD_URL_BASE}/{CARD_FILE}?v={version}")
    except Exception:
        _LOGGER.debug("Card static path / resource registration skipped", exc_info=True)

    async def async_handle_refresh(call: ServiceCall) -> None:
        """Handle refresh service call."""
        _LOGGER.info("Manual refresh requested via service")
        for entry in hass.config_entries.async_entries(DOMAIN):
            coordinator: PoltavaPowerOffCoordinator | None = getattr(entry, "runtime_data", None)
            if coordinator is not None:
                await coordinator.async_refresh()  # no debounce: this is a manual call

    hass.services.async_register(DOMAIN, SERVICE_REFRESH, async_handle_refresh, schema=SERVICE_SCHEMA)

    async def async_handle_get_queue(call: ServiceCall) -> dict:
        """The schedule of any queue, for a card that shows "its own" queue on each device."""
        coordinators = [
            c
            for entry in hass.config_entries.async_entries(DOMAIN)
            if (c := getattr(entry, "runtime_data", None)) is not None
        ]
        entity_id = call.data.get("entity_id")
        if entity_id:  # the entry that owns this entity (the view-queue select)
            reg_entry = er.async_get(hass).async_get(entity_id)
            coordinators = [
                c for c in coordinators if reg_entry and c.config_entry.entry_id == reg_entry.config_entry_id
            ]
        if not coordinators:
            raise ServiceValidationError("No loaded Poltava Power Offline entry")
        try:
            return await coordinators[0].async_get_queue_attributes(call.data["queue"].replace(".", "-"))
        except ValueError as err:
            raise ServiceValidationError(str(err)) from err

    hass.services.async_register(
        DOMAIN,
        SERVICE_GET_QUEUE,
        async_handle_get_queue,
        schema=GET_QUEUE_SCHEMA,
        supports_response=SupportsResponse.ONLY,
    )

    return True


async def _async_register_card_resource(hass: HomeAssistant, url: str) -> None:
    """Register the card as a Lovelace resource (storage mode) with ?v=<version>.

    An existing resource (added manually, or with the old /local/ path) is updated to this URL.
    """
    lovelace = hass.data.get("lovelace")
    resources = getattr(lovelace, "resources", None) if lovelace else None
    if resources is None or not hasattr(resources, "async_create_item"):
        return  # resources in YAML mode: leave them alone
    if not resources.loaded:
        await resources.async_load()
        resources.loaded = True
    for item in resources.async_items():
        existing = item.get("url", "")
        if any(f"{base}/{CARD_FILE}" in existing for base in (CARD_URL_BASE, LEGACY_CARD_URL_BASE)):
            if existing != url:
                await resources.async_update_item(item["id"], {"res_type": "module", "url": url})
            return
    await resources.async_create_item({"res_type": "module", "url": url})


async def async_migrate_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Version 1 entries had no source (they were Poltava, energy-ua.info): give them the default one."""
    if entry.version > 2:
        return False  # created by a newer version of the integration
    if entry.version == 1:
        from .config_flow import unique_id_for
        from .const import CONF_SOURCE, POWEROFF_GROUP_CONF
        from .sources import DEFAULT_SOURCE

        queue = entry.data[POWEROFF_GROUP_CONF]
        hass.config_entries.async_update_entry(
            entry,
            data={**entry.data, CONF_SOURCE: DEFAULT_SOURCE},
            unique_id=unique_id_for(DEFAULT_SOURCE, queue),
            version=2,
        )
        _LOGGER.info("Migrated %s to config entry version 2 (source %s)", entry.title, DEFAULT_SOURCE)
    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Set up Poltava Power Offline from a config entry."""

    coordinator = PoltavaPowerOffCoordinator(hass, entry)
    # Load the cached schedule first: if the site is down right now we start from cache, not from nothing
    await coordinator.async_load_cache()
    await coordinator.async_config_entry_first_refresh()

    entry.runtime_data = coordinator

    # Created before the platforms (they add its entities), started after them (they hear its first events)
    coordinator.emergency = _emergency_monitor(hass, coordinator, entry)
    if coordinator.emergency is None:
        _remove_emergency_entities(hass, entry)
    else:
        await coordinator.emergency.async_load()

    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)

    if coordinator.emergency is not None:
        coordinator.emergency.async_start()

    # "Today" and "tomorrow" are worked out when the entities write their states. Without this they keep
    # yesterday's meaning until the next poll, up to UPDATE_INTERVAL after midnight.
    @callback
    def _new_day(_now: datetime) -> None:
        coordinator.async_update_listeners()

    entry.async_on_unload(async_track_time_change(hass, _new_day, hour=0, minute=0, second=0))

    return True


def _emergency_monitor(
    hass: HomeAssistant, coordinator: PoltavaPowerOffCoordinator, entry: ConfigEntry
) -> EmergencyMonitor | None:
    """The monitor of an entry that has a power sensor and a home address in its options."""
    options = entry.options
    if not all(options.get(key) for key in EMERGENCY_OPTIONS):
        return None
    address = Address(options[CONF_FILIAL_ID], options[CONF_CITY_ID], options[CONF_STREET_ID], options[CONF_HOUSE])
    return EmergencyMonitor(hass, coordinator, PoeAddressClient(), address, options[CONF_POWER_ENTITY])


def _remove_emergency_entities(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Options cleared: don't leave the emergency entities behind as unavailable."""
    registry = er.async_get(hass)
    for platform, suffix in ((Platform.BINARY_SENSOR, "emergency"), (Platform.EVENT, "emergency_event")):
        entity_id = registry.async_get_entity_id(platform, DOMAIN, f"{entry.entry_id}-{suffix}")
        if entity_id:
            registry.async_remove(entity_id)


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Unload a config entry."""
    coordinator: PoltavaPowerOffCoordinator = entry.runtime_data
    if coordinator.emergency is not None:
        coordinator.emergency.async_stop()
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
