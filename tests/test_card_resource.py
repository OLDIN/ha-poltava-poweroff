"""The card must not be served under /local/: HA answers 404s there with a 31-day Cache-Control."""

from __future__ import annotations

from types import SimpleNamespace

from custom_components.poltava_poweroff import CARD_URL_BASE, _async_register_card_resource

NEW_URL = f"{CARD_URL_BASE}/poweroff-timeline-card.js?v=0.7.2"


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
    hass = SimpleNamespace(data={"lovelace": SimpleNamespace(resources=resources)})
    await _async_register_card_resource(hass, NEW_URL)
    return [item["url"] for item in resources.items]


def test_card_is_not_served_under_local() -> None:
    assert not CARD_URL_BASE.startswith("/local/")


async def test_old_local_resource_is_moved_not_duplicated() -> None:
    resources = FakeResources("/other.js", "/local/poltava_poweroff/poweroff-timeline-card.js?v=0.7.1-1")
    assert await _register(resources) == ["/other.js", NEW_URL]


async def test_current_resource_is_left_alone() -> None:
    assert await _register(FakeResources(NEW_URL)) == [NEW_URL]


async def test_missing_resource_is_created() -> None:
    assert await _register(FakeResources("/other.js")) == ["/other.js", NEW_URL]
