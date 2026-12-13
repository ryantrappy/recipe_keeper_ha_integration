"""Exercise one-way publishing through Home Assistant with synthetic records."""

from datetime import UTC, datetime
from unittest.mock import AsyncMock, call

import pytest
from homeassistant.auth.models import User
from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import Context, HomeAssistant
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from pytest_homeassistant_custom_component.common import MockConfigEntry

DAY = "2026-10-24"
NEXT_DAY = "2026-10-25"
RECIPE = {"id": "rk-soup", "title": "Tomato soup", "ingredients": "1 tomato"}


async def action(hass: HomeAssistant, name: str, data: dict) -> dict:
    return await hass.services.async_call(
        "recipe_keeper", name, data, blocking=True, return_response=True
    )


def planned(ident: str, day: str) -> dict:
    return {
        "id": ident,
        "title": RECIPE["title"],
        "date": day,
        "meal_type": "Dinner",
        "match": "matched",
        "recipe": RECIPE,
    }


def sitting(day: str, recipe_id: str) -> dict:
    return {
        "attributes": {
            "date": day,
            "meal_category_id": "dinner",
            "meal_recipe_id": recipe_id,
        }
    }


@pytest.fixture
async def sync_setup(
    hass: HomeAssistant, entry: MockConfigEntry, client: AsyncMock
) -> tuple[dict, AsyncMock]:
    client.sync.return_value["last_successful_sync_at"] = datetime.now(UTC).isoformat()
    client.sync_snapshot.return_value = {
        "account_id": "recipe-account",
        "complete": True,
        "stale": False,
        "meals": [planned("m1", DAY), planned("m2", NEXT_DAY)],
        "unresolved_operations": [],
    }
    assert await hass.config_entries.async_setup(entry.entry_id)
    frame = MockConfigEntry(
        domain="skylight", title="Kitchen", state=ConfigEntryState.LOADED
    )
    frame.add_to_hass(hass)
    api = AsyncMock()
    api.get_meal_categories.return_value = {
        "data": [{"id": "dinner", "attributes": {"label": "Dinner"}}]
    }
    api.get_recipes.return_value = {"data": []}
    api.get_meals.return_value = {"data": []}
    api.create_recipe.return_value = {"data": {"id": "sk-soup"}}
    api.create_meal_sitting.return_value = {"data": {"id": "sk-meal"}}
    hass.data["skylight"] = {frame.entry_id: {"frame_id": "frame-1", "api": api}}
    return {
        "config_entry_id": entry.entry_id,
        "skylight_entry_id": frame.entry_id,
        "start_date": DAY,
        "end_date": NEXT_DAY,
    }, api


async def test_preview_and_publish_reuses_one_recipe(
    hass: HomeAssistant, sync_setup: tuple[dict, AsyncMock], client: AsyncMock
) -> None:
    data, api = sync_setup
    preview = await action(hass, "preview_skylight_sync", data)
    assert [row["status"] for row in preview["rows"]] == ["publish", "publish"]
    api.create_recipe.assert_not_awaited()
    api.create_meal_sitting.assert_not_awaited()
    result = await action(
        hass, "publish_skylight_meals", {**data, "revision": preview["revision"]}
    )
    assert result == {"added": 2, "uncertain": None}
    api.create_recipe.assert_awaited_once_with(
        "frame-1",
        meal_category_id="dinner",
        summary="Tomato soup",
        description="Ingredients\n1 tomato",
    )
    assert [
        call.kwargs["recipe_id"] for call in api.create_meal_sitting.await_args_list
    ] == [
        "sk-soup",
        "sk-soup",
    ]
    api.get_recipes.return_value = {
        "data": [{"id": "sk-soup", "attributes": {"summary": "Tomato soup"}}]
    }
    api.get_meals.return_value = {
        "data": [sitting(DAY, "sk-soup"), sitting(NEXT_DAY, "sk-soup")]
    }
    client.sync_snapshot.return_value["meals"] = [planned("m2", NEXT_DAY)]
    latest = await action(hass, "preview_skylight_sync", data)
    assert [row["status"] for row in latest["rows"]] == ["review", "scheduled"]
    with pytest.raises(ServiceValidationError, match="Preview Skylight sync again"):
        await action(
            hass, "publish_skylight_meals", {**data, "revision": preview["revision"]}
        )
    assert api.create_meal_sitting.await_count == 2


async def test_uncertain_meal_is_held_and_other_slot_is_not_overwritten(
    hass: HomeAssistant, sync_setup: tuple[dict, AsyncMock]
) -> None:
    data, api = sync_setup
    api.create_meal_sitting.side_effect = TimeoutError
    preview = await action(hass, "preview_skylight_sync", data)
    result = await action(
        hass, "publish_skylight_meals", {**data, "revision": preview["revision"]}
    )
    assert result["added"] == 0
    assert result["uncertain"] == "Tomato soup"
    assert result["date"] == DAY
    assert "Scheduling Skylight dinner failed (TimeoutError)" in result["detail"]
    api.get_recipes.return_value = {
        "data": [{"id": "sk-soup", "attributes": {"summary": "Tomato soup"}}]
    }
    api.get_meals.return_value = {"data": [sitting(NEXT_DAY, "other-recipe")]}
    next_preview = await action(hass, "preview_skylight_sync", data)
    assert [row["status"] for row in next_preview["rows"]] == ["review", "review"]
    api.create_meal_sitting.assert_awaited_once()


async def test_publishing_requires_admin(
    hass: HomeAssistant, sync_setup: tuple[dict, AsyncMock], hass_read_only_user: User
) -> None:
    data, api = sync_setup
    preview = await action(hass, "preview_skylight_sync", data)
    with pytest.raises(HomeAssistantError):
        await hass.services.async_call(
            "recipe_keeper",
            "publish_skylight_meals",
            {**data, "revision": preview["revision"]},
            blocking=True,
            return_response=True,
            context=Context(user_id=hass_read_only_user.id),
        )
    api.create_recipe.assert_not_awaited()
    api.create_meal_sitting.assert_not_awaited()


async def test_toolbar_visibility(
    hass: HomeAssistant, entry: MockConfigEntry, sync_setup: tuple[dict, AsyncMock]
) -> None:
    accounts = await action(hass, "get_accounts", {})
    assert accounts["accounts"][0]["show_skylight"] is True
    hass.config_entries.async_update_entry(
        entry, options={**entry.options, "show_skylight": False}
    )
    accounts = await action(hass, "get_accounts", {})
    assert accounts["accounts"][0]["show_skylight"] is False


async def test_dinner_only_and_safe_failure(
    hass: HomeAssistant,
    sync_setup: tuple[dict, AsyncMock],
    client: AsyncMock,
    caplog: pytest.LogCaptureFixture,
) -> None:
    data, api = sync_setup
    client.sync_snapshot.return_value["meals"][0]["meal_type"] = "Lunch"
    api.get_meal_categories.return_value["data"].append(
        {"id": "lunch", "attributes": {"label": "Lunch"}}
    )
    api.create_recipe.side_effect = RuntimeError(
        "POST /api/frames/private/meals/recipes → 422: private-body — sent secret"
    )
    preview = await action(hass, "preview_skylight_sync", data)
    assert preview["rows"][0]["slot"] == "dinner"
    result = await action(
        hass, "publish_skylight_meals", {**data, "revision": preview["revision"]}
    )
    assert "Creating the Skylight recipe" in result["detail"]
    assert "HTTP 422" in result["detail"]
    assert result["detail"] in caplog.text
    assert "private-body" not in caplog.text + str(result)
    assert "sent secret" not in caplog.text + str(result)
    assert "frames/private" not in caplog.text + str(result)
    followup = await action(hass, "preview_skylight_sync", data)
    assert result["detail"] in followup["rows"][0]["message"]
    assert followup["rows"][0]["status"] == "review"
    api.create_recipe.assert_awaited_once()
    api.create_meal_sitting.assert_not_awaited()


async def test_missing_recipe_id_stops_scheduling(
    hass: HomeAssistant, sync_setup: tuple[dict, AsyncMock]
) -> None:
    data, api = sync_setup
    api.create_recipe.return_value = {}
    preview = await action(hass, "preview_skylight_sync", data)
    result = await action(
        hass, "publish_skylight_meals", {**data, "revision": preview["revision"]}
    )
    assert "no usable ID" in result["detail"]
    api.create_meal_sitting.assert_not_awaited()


async def test_missing_ids_confirmed_by_readback_continue_batch(
    hass: HomeAssistant, sync_setup: tuple[dict, AsyncMock]
) -> None:
    data, api = sync_setup
    preview = await action(hass, "preview_skylight_sync", data)
    api.create_recipe.return_value = {}
    api.create_meal_sitting.return_value = {}
    api.get_recipes.side_effect = [
        {"data": []},
        {
            "data": [
                {
                    "id": "sk-soup",
                    "attributes": {
                        "summary": "Tomato soup",
                        "description": "Ingredients\n1 tomato",
                    },
                }
            ]
        },
    ]
    api.get_meals.side_effect = [
        {"data": []},
        {"data": [sitting(DAY, "sk-soup")]},
        {"data": [sitting(NEXT_DAY, "sk-soup")]},
    ]
    result = await action(
        hass, "publish_skylight_meals", {**data, "revision": preview["revision"]}
    )
    assert result == {"added": 2, "uncertain": None}
    api.create_recipe.assert_awaited_once()
    assert api.create_meal_sitting.await_count == 2
    assert api.get_meals.await_args_list == [
        call("frame-1", DAY, "2026-10-26"),
        call("frame-1", DAY, "2026-10-26"),
        call("frame-1", DAY, NEXT_DAY),
        call("frame-1", NEXT_DAY, "2026-10-26"),
    ]


async def test_missing_id_wrong_recipe_stops_batch(
    hass: HomeAssistant, sync_setup: tuple[dict, AsyncMock]
) -> None:
    data, api = sync_setup
    preview = await action(hass, "preview_skylight_sync", data)
    api.create_meal_sitting.return_value = {}
    api.get_meals.side_effect = [{"data": []}, {"data": [sitting(DAY, "other")]}]
    result = await action(
        hass, "publish_skylight_meals", {**data, "revision": preview["revision"]}
    )
    assert result["added"] == 0
    assert "no usable ID" in result["detail"]
    api.create_meal_sitting.assert_awaited_once()


async def test_explicit_retry_only_missing_and_no_replay(
    hass: HomeAssistant, sync_setup: tuple[dict, AsyncMock], client: AsyncMock
) -> None:
    data, api = sync_setup
    later = client.sync_snapshot.return_value["meals"][1]
    later["recipe"] = {"id": "different", "title": "Unrelated"}
    api.create_recipe.return_value = {}

    async def preview() -> dict:
        return await action(hass, "preview_skylight_sync", data)

    async def publish(plan: dict) -> dict:
        return await action(
            hass, "publish_skylight_meals", {**data, "revision": plan["revision"]}
        )

    await publish(await preview())
    normal = await preview()
    assert normal["rows"][0]["status"] == "review"
    data["retry_missing"] = True
    recovery = await preview()
    assert [r["status"] for r in recovery["rows"]] == ["publish", "skipped"]
    with pytest.raises(ServiceValidationError):
        await publish(normal)
    await publish(recovery)
    with pytest.raises(ServiceValidationError):
        await publish(recovery)
    api.create_recipe.return_value = {"data": {"id": "recovered"}}
    result = await publish(await preview())
    assert result["added"] == 1
    api.create_meal_sitting.assert_awaited_once_with(
        "frame-1", date=DAY, meal_category_id="dinner", recipe_id="recovered"
    )


async def test_retry_rechecks_cookbook_before_copy(
    hass: HomeAssistant, sync_setup: tuple[dict, AsyncMock]
) -> None:
    data, api = sync_setup
    api.create_recipe.return_value = {}
    old = await action(hass, "preview_skylight_sync", data)
    await action(hass, "publish_skylight_meals", {**data, "revision": old["revision"]})
    data["retry_missing"] = True
    recovery = await action(hass, "preview_skylight_sync", data)
    api.get_recipes.return_value = {
        "data": [{"id": "new", "attributes": {"summary": "Tomato soup"}}]
    }
    with pytest.raises(ServiceValidationError):
        await action(
            hass, "publish_skylight_meals", {**data, "revision": recovery["revision"]}
        )
    api.create_recipe.assert_awaited_once()
    api.create_meal_sitting.assert_not_awaited()


async def test_final_dinner_protected_by_exclusive_end_date(
    hass: HomeAssistant, sync_setup: tuple[dict, AsyncMock]
) -> None:
    data, api = sync_setup
    dinner = sitting(DAY, "other")
    dinner["attributes"]["instances"] = [NEXT_DAY]

    async def get_meals(frame_id: str, start: str, stop: str) -> dict:
        return {"data": [dinner] if start <= NEXT_DAY < stop else []}

    api.get_meals.side_effect = get_meals
    preview = await action(hass, "preview_skylight_sync", data)
    assert [row["status"] for row in preview["rows"]] == ["publish", "review"]
    one_day = await action(
        hass, "preview_skylight_sync", {**data, "start_date": NEXT_DAY}
    )
    assert one_day["rows"][0]["status"] == "review"
    assert "another meal" in one_day["rows"][0]["message"]
    api.create_meal_sitting.assert_not_awaited()
