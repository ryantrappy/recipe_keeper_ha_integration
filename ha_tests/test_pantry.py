"""Pantry management saves HA preferences without reloading the cloud client."""

import asyncio
from unittest.mock import AsyncMock, patch

import pytest
from homeassistant.auth.models import User
from homeassistant.core import Context, HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from pytest_homeassistant_custom_component.common import MockConfigEntry


async def pantry_action(
    hass: HomeAssistant, entry: MockConfigEntry, name: str, ingredient: str
) -> dict:
    return await hass.services.async_call(
        "recipe_keeper",
        name,
        {"config_entry_id": entry.entry_id, "ingredient": ingredient},
        blocking=True,
        return_response=True,
    )


async def test_pantry_add_remove_preserves_options_without_cloud_edits_or_reload(
    hass: HomeAssistant,
    entry: MockConfigEntry,
    client: AsyncMock,
) -> None:
    hass.config_entries.async_update_entry(
        entry,
        options={
            **entry.options,
            "todo_entity": "todo.groceries",
            "future_option": "preserve",
        },
    )
    assert await hass.config_entries.async_setup(entry.entry_id)
    with patch(
        "homeassistant.config_entries.ConfigEntries.async_reload", return_value=True
    ) as reload:
        result = await pantry_action(hass, entry, "add_pantry_staple", " Black pepper ")
        assert result["pantry_staples"] == ["olive oil", "Black pepper"]
        assert (
            await pantry_action(hass, entry, "add_pantry_staple", "black pepper")
        ) == result
        await hass.async_block_till_done()
        assert entry.options["allow_edits"] is False
        assert entry.options["todo_entity"] == "todo.groceries"
        assert entry.options["future_option"] == "preserve"
        reload.assert_not_awaited()
        client.close.assert_not_awaited()
        client.edit.assert_not_awaited()
        assert client.sync.await_count == 1
    assert await hass.config_entries.async_unload(entry.entry_id)
    assert await hass.config_entries.async_setup(entry.entry_id)
    response = await hass.services.async_call(
        "recipe_keeper", "get_accounts", {}, blocking=True, return_response=True
    )
    assert response["accounts"][0]["pantry_staples"] == ["olive oil", "Black pepper"]
    result = await pantry_action(hass, entry, "remove_pantry_staple", "BLACK PEPPER")
    assert result["pantry_staples"] == ["olive oil"]
    assert entry.options["pantry_staples"] == ["olive oil"]


async def test_concurrent_pantry_additions_do_not_lose_entries(
    hass: HomeAssistant,
    entry: MockConfigEntry,
    client: AsyncMock,
) -> None:
    assert await hass.config_entries.async_setup(entry.entry_id)
    await asyncio.gather(
        pantry_action(hass, entry, "add_pantry_staple", "salt"),
        pantry_action(hass, entry, "add_pantry_staple", "black pepper"),
    )
    assert set(entry.options["pantry_staples"]) == {"olive oil", "salt", "black pepper"}


@pytest.mark.parametrize("name", ["add_pantry_staple", "remove_pantry_staple"])
async def test_pantry_changes_require_admin(
    hass: HomeAssistant,
    entry: MockConfigEntry,
    client: AsyncMock,
    hass_read_only_user: User,
    name: str,
) -> None:
    assert await hass.config_entries.async_setup(entry.entry_id)
    with pytest.raises(HomeAssistantError):
        await hass.services.async_call(
            "recipe_keeper",
            name,
            {"config_entry_id": entry.entry_id, "ingredient": "salt"},
            blocking=True,
            return_response=True,
            context=Context(user_id=hass_read_only_user.id),
        )
    assert entry.options["pantry_staples"] == ["olive oil"]


async def test_pantry_limit_preserves_saved_configuration(
    hass: HomeAssistant,
    entry: MockConfigEntry,
    client: AsyncMock,
) -> None:
    staples = [f"ingredient {i}" for i in range(500)]
    hass.config_entries.async_update_entry(entry, options={"pantry_staples": staples})
    assert await hass.config_entries.async_setup(entry.entry_id)
    with pytest.raises(HomeAssistantError, match="500 pantry staples"):
        await pantry_action(hass, entry, "add_pantry_staple", "one more")
    assert entry.options["pantry_staples"] == staples


async def test_pantry_only_options_do_not_reload_but_credentials_do(
    hass: HomeAssistant,
    entry: MockConfigEntry,
    client: AsyncMock,
) -> None:
    assert await hass.config_entries.async_setup(entry.entry_id)
    with patch(
        "homeassistant.config_entries.ConfigEntries.async_reload", return_value=True
    ) as reload:
        await hass.config_entries.options.async_init(
            entry.entry_id,
            data={"allow_edits": False, "pantry_staples": "olive oil\nsalt"},
        )
        await hass.async_block_till_done()
        reload.assert_not_awaited()
        hass.config_entries.async_update_entry(
            entry, data={**entry.data, "password": "new-synthetic-password"}
        )
        await hass.async_block_till_done()
        reload.assert_awaited_once_with(entry.entry_id)


async def test_default_shopping_list_is_saved_in_account_options(
    hass: HomeAssistant,
    entry: MockConfigEntry,
    client: AsyncMock,
    hass_read_only_user: User,
) -> None:
    assert await hass.config_entries.async_setup(entry.entry_id)
    hass.states.async_set("todo.groceries", "0")
    data = {"config_entry_id": entry.entry_id, "todo_entity": "todo.groceries"}
    with pytest.raises(HomeAssistantError):
        await hass.services.async_call(
            "recipe_keeper",
            "set_default_shopping_list",
            data,
            blocking=True,
            return_response=True,
            context=Context(user_id=hass_read_only_user.id),
        )
    assert "todo_entity" not in entry.options
    await hass.services.async_call(
        "recipe_keeper",
        "set_default_shopping_list",
        data,
        blocking=True,
        return_response=True,
    )
    await hass.async_block_till_done()
    assert dict(entry.options) == {
        "allow_edits": False,
        "pantry_staples": ["olive oil"],
        "todo_entity": "todo.groceries",
    }
    client.close.assert_not_awaited()
    accounts = await hass.services.async_call(
        "recipe_keeper",
        "get_accounts",
        {},
        blocking=True,
        return_response=True,
    )
    assert accounts["accounts"][0]["todo_entity"] == "todo.groceries"
