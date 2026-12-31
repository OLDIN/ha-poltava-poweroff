"""The card is copied to config/www, which HA serves while the integrations are still loading."""

from pathlib import Path

import pytest
from homeassistant.components.http import StaticPathConfig
from homeassistant.setup import async_setup_component

from custom_components.poltava_poweroff import card_files
from custom_components.poltava_poweroff.card_files import LOCAL_URL, async_publish_card
from custom_components.poltava_poweroff.const import DOMAIN


@pytest.fixture
def source(tmp_path: Path) -> Path:
    folder = tmp_path / "package"
    (folder / "sub").mkdir(parents=True)
    (folder / "card.js").write_text("new")
    (folder / "sub" / "font.woff2").write_bytes(b"wOF2")
    return folder


@pytest.fixture
async def www(hass, tmp_path: Path, monkeypatch) -> Path:
    folder = tmp_path / "www"
    monkeypatch.setattr(card_files, "_www_dir", lambda _hass: folder)
    assert await async_setup_component(hass, "http", {})
    return folder


async def _serve_local(hass, www: Path) -> None:
    www.mkdir()
    await hass.http.async_register_static_paths([StaticPathConfig("/local", str(www), True)])


async def test_copy_is_served_from_local(hass, hass_client, www, source) -> None:
    await _serve_local(hass, www)
    (www / DOMAIN).mkdir()
    (www / DOMAIN / "card.js").write_text("old")

    assert await async_publish_card(hass, source) == LOCAL_URL

    client = await hass_client()
    response = await client.get(f"{LOCAL_URL}/card.js")
    assert response.status == 200
    assert await response.text() == "new"
    assert (www / DOMAIN / "sub" / "font.woff2").read_bytes() == b"wOF2"
    assert not list(www.rglob("*.part"))


async def test_unchanged_files_are_left_alone(hass, www, source) -> None:
    await _serve_local(hass, www)
    await async_publish_card(hass, source)
    before = (www / DOMAIN / "card.js").stat().st_ino
    await async_publish_card(hass, source)
    assert (www / DOMAIN / "card.js").stat().st_ino == before


async def test_www_made_now_is_used_only_after_a_restart(hass, www, source) -> None:
    assert await async_publish_card(hass, source) is None
    assert (www / DOMAIN / "card.js").is_file()


async def test_failed_copy_keeps_the_old_path(hass, www, source, caplog) -> None:
    await _serve_local(hass, www)
    (www / DOMAIN).write_text("a file where the folder should be")
    assert await async_publish_card(hass, source) is None
    assert "Could not copy the card" in caplog.text
