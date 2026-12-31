"""The dashboard resource of the card points to one URL, whatever it was before."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from custom_components.poltava_poweroff import CARD_URL_BASE, _async_register_card_resource
from custom_components.poltava_poweroff.card_files import LOCAL_URL

NEW_URL = f"{LOCAL_URL}/poweroff-timeline-card.js?v=0.7.2"


class FakeResources:
    loaded = True

    def __init__(self, *urls: str) -> None:
        self.items = [{"id": str(i), "url": url} for i, url in enumerate(urls)]

    def async_items(self):
        return self.items

    async def async_create_item(self, data):
        self.items.append({"id": str(len(self.items)), "url": data["url"]})

    async def async_update_item(self, item_id, data):
        next(i for i in self.items if i["id"] == item_id)["url"] = data["url"]


async def _register(resources: FakeResources) -> list[str]:
    hass: Any = SimpleNamespace(data={"lovelace": SimpleNamespace(resources=resources)})
    await _async_register_card_resource(hass, NEW_URL)
    return [item["url"] for item in resources.items]


@pytest.mark.parametrize("base", [CARD_URL_BASE, LOCAL_URL])
async def test_old_resource_is_moved_not_duplicated(base) -> None:
    resources = FakeResources("/other.js", f"{base}/poweroff-timeline-card.js?v=0.7.1-1")
    assert await _register(resources) == ["/other.js", NEW_URL]


async def test_current_resource_is_left_alone() -> None:
    assert await _register(FakeResources(NEW_URL)) == [NEW_URL]


async def test_missing_resource_is_created() -> None:
    assert await _register(FakeResources("/other.js")) == ["/other.js", NEW_URL]
