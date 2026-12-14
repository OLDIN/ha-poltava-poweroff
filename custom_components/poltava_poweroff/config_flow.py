"""Config flow for Poltava Power Offline: pick a schedule source, then a queue.

The same two steps are used to add an entry and to reconfigure one later
(Settings → Devices & Services → the entry → ⋮ → Reconfigure).

The options (entry → Configure) hold the power sensor and the home address for the emergency outage lookup.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from typing import Any

import voluptuous as vol
from homeassistant import config_entries
from homeassistant.config_entries import ConfigFlowResult
from homeassistant.core import callback
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.selector import (
    EntitySelector,
    EntitySelectorConfig,
    SelectOptionDict,
    SelectSelector,
    SelectSelectorConfig,
    SelectSelectorMode,
)

from .const import (
    CONF_CITY_ID,
    CONF_FILIAL_ID,
    CONF_HOUSE,
    CONF_POWER_ENTITY,
    CONF_SOURCE,
    CONF_STREET_ID,
    DOMAIN,
    POWEROFF_GROUP_CONF,
    group_display,
)
from .poe_address import FILIALS, Address, AmbiguousAddress, PoeAddressClient
from .sources import DEFAULT_SOURCE, SOURCES, get_source
from .sources.base import ScraperError

_LOGGER = logging.getLogger(__name__)


def unique_id_for(source_id: str, queue: str) -> str:
    """One entry per source and queue: the same queue number means different things in different regions."""
    return f"{source_id}:{queue}"


def _source_schema(default: str) -> vol.Schema:
    return vol.Schema(
        {
            vol.Required(CONF_SOURCE, default=default): SelectSelector(
                SelectSelectorConfig(
                    options=list(SOURCES),
                    translation_key="source",  # names come from strings.json → selector.source.options
                    mode=SelectSelectorMode.LIST,
                )
            ),
        }
    )


def _queue_schema(source_id: str, default: str | None) -> vol.Schema:
    # Dropdown "1.1 … 6.2"; the stored value keeps the "1-1" form
    queues = {q: group_display(q) for q in get_source(source_id).queues}
    key = vol.Required(POWEROFF_GROUP_CONF, default=default) if default in queues else vol.Required(POWEROFF_GROUP_CONF)
    return vol.Schema({key: vol.In(queues)})


async def _move_entities_to_queue(hass, entry_id: str, old_queue: str, new_queue: str) -> None:
    """Sensor and calendar unique ids contain the queue: rename them so the same entities
    (entity ids, history, automations) follow the new queue instead of new "_2" entities appearing."""
    old, new = f"{entry_id}-{old_queue}-", f"{entry_id}-{new_queue}-"

    @callback
    def migrate(entity: er.RegistryEntry) -> dict[str, str] | None:
        if entity.unique_id.startswith(old):
            return {"new_unique_id": new + entity.unique_id[len(old) :]}
        return None

    await er.async_migrate_entries(hass, entry_id, migrate)


class PoltavaPowerOffConfigFlow(config_entries.ConfigFlow, domain=DOMAIN):
    """Handle a config flow for Poltava Power Offline."""

    VERSION = 2  # 2: the schedule source is stored in the entry (see async_migrate_entry)

    def __init__(self) -> None:
        self._source_id: str = DEFAULT_SOURCE

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: config_entries.ConfigEntry) -> PoltavaPowerOffOptionsFlow:
        return PoltavaPowerOffOptionsFlow()

    # ----------------------------------------------------------------- add

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        """Step 1: where the schedule comes from."""
        if user_input is not None:
            self._source_id = user_input[CONF_SOURCE]
            return await self.async_step_queue()
        return self.async_show_form(step_id="user", data_schema=_source_schema(DEFAULT_SOURCE))

    async def async_step_queue(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        """Step 2: which queue, among the queues of the chosen source."""
        errors: dict[str, str] = {}
        if user_input is not None:
            queue = user_input[POWEROFF_GROUP_CONF]
            await self.async_set_unique_id(unique_id_for(self._source_id, queue))
            self._abort_if_unique_id_configured()
            errors = await self._validate(queue)
            if not errors:
                return self.async_create_entry(
                    title=self._title(queue), data={CONF_SOURCE: self._source_id, POWEROFF_GROUP_CONF: queue}
                )
        return self.async_show_form(
            step_id="queue",
            data_schema=_queue_schema(self._source_id, None),
            errors=errors,
        )

    # ----------------------------------------------------------- reconfigure

    async def async_step_reconfigure(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        """Change the source (and queue) of an existing entry; its entities and history stay."""
        entry = self._get_reconfigure_entry()
        current = entry.data.get(CONF_SOURCE, DEFAULT_SOURCE)
        if user_input is not None:
            self._source_id = user_input[CONF_SOURCE]
            return await self.async_step_reconfigure_queue()
        return self.async_show_form(step_id="reconfigure", data_schema=_source_schema(current))

    async def async_step_reconfigure_queue(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        entry = self._get_reconfigure_entry()
        errors: dict[str, str] = {}
        if user_input is not None:
            queue = user_input[POWEROFF_GROUP_CONF]
            unique_id = unique_id_for(self._source_id, queue)
            await self.async_set_unique_id(unique_id)
            if unique_id != entry.unique_id:
                self._abort_if_unique_id_configured()
            errors = await self._validate(queue)
            if not errors:
                old_queue = entry.data.get(POWEROFF_GROUP_CONF)
                if old_queue != queue:
                    await _move_entities_to_queue(self.hass, entry.entry_id, str(old_queue), queue)
                return self.async_update_reload_and_abort(
                    entry,
                    unique_id=unique_id,
                    title=self._title(queue),
                    data={**entry.data, CONF_SOURCE: self._source_id, POWEROFF_GROUP_CONF: queue},
                )
        return self.async_show_form(
            step_id="reconfigure_queue",
            data_schema=_queue_schema(self._source_id, entry.data.get(POWEROFF_GROUP_CONF)),
            errors=errors,
        )

    # --------------------------------------------------------------- helpers

    def _title(self, queue: str) -> str:
        return f"{get_source(self._source_id).title} {group_display(queue)}"

    async def _validate(self, queue: str) -> dict[str, str]:
        try:
            if not await get_source(self._source_id).create(queue).validate():
                return {"base": "cannot_connect"}
        except Exception:
            _LOGGER.exception("Unexpected exception")
            return {"base": "unknown"}
        return {}


def _dropdown(choices: list[tuple[str, str]], *, searchable: bool = False) -> SelectSelector:
    """A dropdown of (value, label). The frontend adds a search field only with custom_value."""
    return SelectSelector(
        SelectSelectorConfig(
            options=[SelectOptionDict(value=value, label=label) for value, label in choices],
            mode=SelectSelectorMode.DROPDOWN,
            custom_value=searchable,
        )
    )


def _by_label(items: list[tuple[str, str]]) -> dict[str, str]:
    """{name: id} for a searchable picker, which prints the value itself; namesakes get their id added."""
    choices: dict[str, str] = {}
    for item_id, name in items:
        choices[f"{name} ({item_id})" if name in choices else name] = item_id
    return choices


class PoltavaPowerOffOptionsFlow(config_entries.OptionsFlowWithReload):
    """Power sensor and home address: district -> city -> street -> house, as on poe.pl.ua."""

    def __init__(self) -> None:
        self._client = PoeAddressClient()
        self._options: dict[str, str] = {}
        self._lists: dict[str, dict[str, str]] = {}  # step -> {label: id}, to ask the site once

    async def async_step_init(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        if user_input is not None:
            chosen = {key: user_input.get(key) for key in (CONF_POWER_ENTITY, CONF_FILIAL_ID)}
            if not all(chosen.values()):
                return self.async_create_entry(data={})  # one of them left empty: turn the lookup off
            self._options = {key: str(value) for key, value in chosen.items()}
            return await self.async_step_city()
        schema = vol.Schema(
            {
                vol.Optional(CONF_POWER_ENTITY): EntitySelector(EntitySelectorConfig(domain="binary_sensor")),
                vol.Optional(CONF_FILIAL_ID): _dropdown(list(FILIALS.items())),
            }
        )
        return self.async_show_form(
            step_id="init", data_schema=self.add_suggested_values_to_schema(schema, self.config_entry.options)
        )

    async def async_step_city(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        return await self._address_step(
            "city",
            CONF_CITY_ID,
            lambda: self._client.cities(self._options[CONF_FILIAL_ID]),
            self.async_step_street,
            user_input,
        )

    async def async_step_street(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        return await self._address_step(
            "street",
            CONF_STREET_ID,
            lambda: self._client.streets(self._options[CONF_FILIAL_ID], self._options[CONF_CITY_ID]),
            self.async_step_house,
            user_input,
        )

    async def async_step_house(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        async def houses() -> list[tuple[str, str]]:
            found = await self._client.houses(
                self._options[CONF_FILIAL_ID], self._options[CONF_CITY_ID], self._options[CONF_STREET_ID]
            )
            return [(name, name) for _, name in found]  # the status request wants the house number itself

        return await self._address_step("house", CONF_HOUSE, houses, self._async_finish, user_input)

    async def _address_step(
        self,
        step_id: str,
        key: str,
        lookup: Callable[[], Awaitable[list[tuple[str, str]]]],
        next_step: Callable[[], Awaitable[ConfigFlowResult]],
        user_input: dict[str, Any] | None,
    ) -> ConfigFlowResult:
        """One dropdown fed by the site. A failed lookup is retried by submitting the form again."""
        errors: dict[str, str] = {}
        choices = self._lists.get(step_id)
        if not choices:
            try:
                choices = self._lists[step_id] = _by_label(await lookup())
            except ScraperError:
                choices = {}
                errors["base"] = "cannot_connect"
        if not choices and not errors:
            errors["base"] = "nothing_found"  # not cached: submitting the form asks again
        value = (user_input or {}).get(key)
        if value and choices:
            if value not in choices:
                errors["base"] = "not_in_list"
            else:
                self._options[key] = choices[value]
                return await next_step()
        return self._address_form(step_id, key, choices, errors)

    def _address_form(
        self, step_id: str, key: str, choices: dict[str, str], errors: dict[str, str]
    ) -> ConfigFlowResult:
        marker = vol.Required(key) if choices else vol.Optional(key)
        schema = vol.Schema({marker: _dropdown([(label, label) for label in choices], searchable=True)})
        stored = self._options.get(key) or self.config_entry.options.get(key)
        current = next((label for label, item in choices.items() if item == stored), None)
        if current:
            schema = self.add_suggested_values_to_schema(schema, {key: current})
        return self.async_show_form(step_id=step_id, data_schema=schema, errors=errors)

    async def _async_finish(self) -> ConfigFlowResult:
        """Ask about the chosen address once: some addresses get no answer at all."""
        address = Address(
            self._options[CONF_FILIAL_ID],
            self._options[CONF_CITY_ID],
            self._options[CONF_STREET_ID],
            self._options[CONF_HOUSE],
        )
        try:
            await self._client.status(address)
        except AmbiguousAddress:
            error = "ambiguous_address"
        except ScraperError:
            error = "cannot_connect"
        else:
            return self.async_create_entry(data=self._options)
        return self._address_form("house", CONF_HOUSE, self._lists["house"], {"base": error})
