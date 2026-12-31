"""Keep the card in config/www, which Home Assistant serves from the first second of a start.

A path registered by an integration answers 404 until the integration is loaded. A dashboard opened
before that shows "Configuration error" instead of the card until the page is reloaded.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path

from homeassistant.core import HomeAssistant

from .const import DOMAIN

_LOGGER = logging.getLogger(__name__)

LOCAL_URL = f"/local/{DOMAIN}"


def _www_dir(hass: HomeAssistant) -> Path:
    return Path(hass.config.path("www"))


def _copy(source: Path, target: Path) -> None:
    """Copy what differs; each file is swapped in whole, a request never sees half of it."""
    for file in sorted(source.rglob("*")):
        if not file.is_file():
            continue
        data = file.read_bytes()
        copy = target / file.relative_to(source)
        if copy.is_file() and copy.read_bytes() == data:
            continue
        copy.parent.mkdir(parents=True, exist_ok=True)
        part = copy.with_name(f"{copy.name}.part")
        part.write_bytes(data)
        os.replace(part, copy)


def _local_is_served(hass: HomeAssistant) -> bool:
    """HA adds /local only when config/www is there as it starts: a folder made now is served after a restart."""
    return any(resource.canonical == "/local" for resource in hass.http.app.router.resources())


async def async_publish_card(hass: HomeAssistant, source: Path) -> str | None:
    """Copy the card files to config/www/<domain>. Returns their base URL, or None while it does not work."""
    try:
        await hass.async_add_executor_job(_copy, source, _www_dir(hass) / DOMAIN)
    except OSError as err:
        _LOGGER.warning("Could not copy the card to config/www (%s): it will be missing while HA starts", err)
        return None
    return LOCAL_URL if _local_is_served(hass) else None
