"""Import durability, explicit selection, and safe recovery through HA actions."""

import asyncio
from datetime import UTC, datetime
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import pytest
from homeassistant.core import CoreState, HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.util.file import WriteError
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.recipe_keeper.shopping_import import ShoppingImporter

START = "2026-10-20"
END = "2026-10-26"


async def prepare(
    hass: HomeAssistant, entry: MockConfigEntry, client: AsyncMock
) -> dict:
    client.sync.return_value["last_successful_sync_at"] = datetime.now(UTC).isoformat()
    client.preview.return_value = {
        "issues": [],
        "selected_items": [
            {"key": "k1", "text": "2 carrots"},
            {"key": "k2", "text": "1 onion"},
        ],
    }
    hass.states.async_set("todo.test", "0", {"supported_features": 1})
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return {
        "config_entry_id": entry.entry_id,
        "start_date": START,
        "end_date": END,
        "selected_keys": ["k1", "k2"],
        "todo_entity": "todo.test",
        "import_id": str(uuid4()),
    }


async def invoke(hass: HomeAssistant, data: dict) -> dict:
    return await hass.services.async_call(
        "recipe_keeper", "import_ingredients", data, blocking=True, return_response=True
    )


async def test_explicit_selection_and_replay(
    hass: HomeAssistant, entry: MockConfigEntry, client: AsyncMock
) -> None:
    data = await prepare(hass, entry, client)
    add = AsyncMock()
    hass.services.async_register("todo", "add_item", add)
    result = await invoke(hass, data)
    assert result["state"] == "complete"
    assert result["added_keys"] == ["k1", "k2"]
    assert result["not_attempted_keys"] == []
    assert add.await_count == 2
    await invoke(hass, data)
    assert add.await_count == 2
    data["import_id"] = str(uuid4())
    result = await invoke(hass, data)
    assert result["skipped_keys"] == ["k1", "k2"]
    assert add.await_count == 2
    assert client.preview.call_args.args[-1] == ["k1", "k2"]
    assert client.preview.call_args.args[-2] == ["olive oil"]


@pytest.mark.parametrize(
    (
        "failure_save",
        "before_count",
        "after_count",
        "state",
        "uncertain",
        "untouched",
        "added",
    ),
    [
        pytest.param(1, 0, 2, "complete", [], [], ["k1", "k2"], id="first-save"),
        pytest.param(2, 0, 0, "interrupted", [], ["k1", "k2"], [], id="before-add"),
        pytest.param(3, 1, 1, "uncertain", ["k1"], ["k2"], [], id="after-add"),
    ],
)
async def test_disk_failure_never_loses_pending_add(
    hass: HomeAssistant,
    entry: MockConfigEntry,
    client: AsyncMock,
    failure_save: int,
    before_count: int,
    after_count: int,
    state: str,
    uncertain: list[str],
    untouched: list[str],
    added: list[str],
) -> None:
    data = await prepare(hass, entry, client)
    add = AsyncMock()
    hass.services.async_register("todo", "add_item", add)
    store = entry.runtime_data.importer.store
    original = store._save
    count = 0

    def write(record: dict) -> None:
        nonlocal count
        count += 1
        if count == failure_save:
            raise WriteError("Synthetic disk full")
        original(record)

    with (
        patch.object(store, "_save", side_effect=write),
        pytest.raises(HomeAssistantError),
    ):
        await invoke(hass, data)
    assert add.await_count == before_count
    entry.runtime_data.importer = ShoppingImporter(hass, entry.entry_id)
    result = await invoke(hass, data)
    assert result["state"] == state
    assert result["added_keys"] == added
    assert result["uncertain_keys"] == uncertain
    assert result["not_attempted_keys"] == untouched
    assert add.await_count == after_count


async def test_unknown_add_and_restart_preserve_remainder(
    hass: HomeAssistant, entry: MockConfigEntry, client: AsyncMock
) -> None:
    data = await prepare(hass, entry, client)
    add = AsyncMock(side_effect=HomeAssistantError("Synthetic lost response"))
    hass.services.async_register("todo", "add_item", add)
    result = await invoke(hass, data)
    assert result["state"] == "uncertain"
    assert result["uncertain_keys"] == ["k1"]
    assert result["not_attempted_keys"] == ["k2"]
    entry.runtime_data.importer = ShoppingImporter(hass, entry.entry_id)
    assert (await invoke(hass, data))["uncertain_keys"] == ["k1"]
    assert add.await_count == 1


async def test_unload_waits_and_stops_remaining_adds(
    hass: HomeAssistant, entry: MockConfigEntry, client: AsyncMock
) -> None:
    data = await prepare(hass, entry, client)
    started, release = asyncio.Event(), asyncio.Event()

    async def add(call) -> None:
        started.set()
        await release.wait()

    handler = AsyncMock(side_effect=add)
    hass.services.async_register("todo", "add_item", handler)
    importing = asyncio.create_task(invoke(hass, data))
    await started.wait()
    closing = asyncio.Event()

    async def closed() -> None:
        closing.set()

    client.close.side_effect = closed
    unloading = asyncio.create_task(hass.config_entries.async_unload(entry.entry_id))
    await closing.wait()
    assert entry.runtime_data.importer.closed
    assert not unloading.done()
    release.set()
    assert (await importing)["state"] == "interrupted"
    assert await unloading
    assert handler.await_count == 1
    assert await hass.config_entries.async_setup(entry.entry_id)
    data["import_id"] = str(uuid4())
    await invoke(hass, data)
    assert handler.await_count == 2
    assert [call.args[0].data["item"] for call in handler.await_args_list] == [
        "2 Carrots",
        "1 Onion",
    ]


async def test_corrupt_ledger_and_stopping_fail_closed(
    hass: HomeAssistant, entry: MockConfigEntry, client: AsyncMock
) -> None:
    data = await prepare(hass, entry, client)
    add = AsyncMock()
    hass.services.async_register("todo", "add_item", add)
    path = entry.runtime_data.importer.store.path
    await hass.async_add_executor_job(path.parent.mkdir, 0o700, True, True)
    await hass.async_add_executor_job(path.write_text, "broken-json")
    with pytest.raises(HomeAssistantError, match="ledger unavailable"):
        await invoke(hass, data)
    hass.set_state(CoreState.stopping)
    with pytest.raises(HomeAssistantError, match="stopping"):
        await invoke(hass, data)
    add.assert_not_awaited()


async def test_cancelled_add_is_never_replayed(
    hass: HomeAssistant, entry: MockConfigEntry, client: AsyncMock
) -> None:
    from datetime import date
    from types import SimpleNamespace

    from homeassistant.core import Context

    data = await prepare(hass, entry, client)
    began = asyncio.Event()

    async def add(call) -> None:
        began.set()
        await asyncio.Event().wait()

    handler = AsyncMock(side_effect=add)
    hass.services.async_register("todo", "add_item", handler)
    importer = entry.runtime_data.importer
    task = asyncio.create_task(
        importer.import_items(
            entry.runtime_data,
            SimpleNamespace(context=Context()),
            date(2026, 10, 20),
            date(2026, 10, 26),
            data["selected_keys"],
            "todo.test",
            data["import_id"],
            False,
        )
    )
    await began.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    entry.runtime_data.importer = ShoppingImporter(hass, entry.entry_id)
    result = await invoke(hass, data)
    assert result["uncertain_keys"] == ["k1"]
    assert result["not_attempted_keys"] == ["k2"]
    assert handler.await_count == 1


@pytest.mark.parametrize(
    "prior", [False, True], ids=["combined-replay", "partial-prior"]
)
async def test_reviewed_combined_import_tracks_original_keys(
    hass: HomeAssistant,
    entry: MockConfigEntry,
    client: AsyncMock,
    prior: bool,
) -> None:
    data = await prepare(hass, entry, client)
    add = AsyncMock()
    hass.services.async_register("todo", "add_item", add)
    if prior:
        client.preview.return_value["selected_items"] = [
            {"key": "k1", "text": "2 cups chicken broth"}
        ]
        await invoke(hass, {**data, "selected_keys": ["k1"]})
        add.reset_mock()
        data["import_id"] = str(uuid4())
    client.preview.return_value["selected_items"] = [
        {"key": "k1", "text": "2 cups chicken broth"},
        {"key": "k2", "text": "1 cup chicken broth"},
    ]
    preview = await hass.services.async_call(
        "recipe_keeper",
        "preview_shopping_quantities",
        {
            k: data[k]
            for k in ("config_entry_id", "start_date", "end_date", "selected_keys")
        },
        blocking=True,
        return_response=True,
    )
    data["plan_revision"] = preview["revision"]
    with pytest.raises(HomeAssistantError, match="Shopping quantities changed"):
        await invoke(hass, {**data, "plan_revision": "0" * 64})
    add.assert_not_awaited()
    if prior:
        with pytest.raises(HomeAssistantError, match="previously imported"):
            await invoke(hass, data)
        add.assert_not_awaited()
        return
    result = await invoke(hass, data)
    assert result["added_keys"] == ["k1", "k2"]
    add.assert_awaited_once()
    assert add.await_args.args[0].data["item"] == "1 Carton of chicken broth"
    result = await invoke(hass, {**data, "import_id": str(uuid4())})
    assert result["skipped_keys"] == ["k1", "k2"]
    add.assert_awaited_once()


async def test_ingredient_details_match_catalog_and_preserve_recipe_lines(
    hass: HomeAssistant, entry: MockConfigEntry, client: AsyncMock
) -> None:
    data = await prepare(hass, entry, client)
    items = [
        {"key": "k1", "text": "2 cups reduced sodium chicken broth"},
        {"key": "k2", "text": "1 saffron thread"},
    ]
    client.preview.return_value["items"] = items
    result = await hass.services.async_call(
        "recipe_keeper",
        "preview_ingredients",
        {
            "config_entry_id": data["config_entry_id"],
            "start_date": START,
            "end_date": END,
            "include_shopping_details": True,
        },
        blocking=True,
        return_response=True,
    )
    assert result["items"] == items
    assert result["shopping_details"] == {
        "k1": {
            "name": "reduced sodium chicken broth",
            "mapping": "Low sodium chicken broth",
            "combine_group": ["Low sodium chicken broth", "fl oz"],
            "quantity": {
                "text": "1 carton of low sodium chicken broth",
                "needed": "16 fl oz",
                "package_reference": "Store size: 32 fl oz per carton",
                "explanation": (
                    "16 fl oz needed ÷ 32 fl oz per carton. Round up to 1 carton."
                ),
                "review": False,
            },
        },
        "k2": {
            "name": "saffron thread",
            "mapping": None,
            "combine_group": ["saffron thread", "each"],
            "quantity": {
                "text": "saffron thread — 1",
                "needed": "1",
                "explanation": (
                    "No applicable package count. The list uses the recipe amount."
                ),
                "review": False,
            },
        },
    }


async def test_shopping_settings_persist_and_reject_duplicate_aliases(
    hass: HomeAssistant,
    entry: MockConfigEntry,
    client: AsyncMock,
) -> None:
    data = await prepare(hass, entry, client)
    account = {"config_entry_id": data["config_entry_id"]}
    settings = await hass.services.async_call(
        "recipe_keeper",
        "get_shopping_settings",
        account,
        blocking=True,
        return_response=True,
    )
    assert settings["products"][0]["size"] == 32
    settings["enabled"] = False
    await hass.services.async_call(
        "recipe_keeper",
        "save_shopping_settings",
        {**account, "settings": settings},
        blocking=True,
        return_response=True,
    )
    await hass.async_block_till_done()
    assert entry.options["shopping_settings"]["enabled"] is False
    assert entry.options["pantry_staples"] == ["olive oil"]
    client.close.assert_not_awaited()
    assert "jerrys-foods" in settings["store_catalogs"]
    customized = entry.options["shopping_settings"]
    hass.config_entries.async_update_entry(
        entry,
        options={
            **entry.options,
            "shopping_settings": {**customized, "products": []},
        },
    )
    preset = await hass.services.async_call(
        "recipe_keeper",
        "get_shopping_settings",
        {**account, "store": "jerrys-foods"},
        blocking=True,
        return_response=True,
    )
    assert preset["products"] == settings["products"]
    assert preset["enabled"] is False
    assert entry.options["shopping_settings"]["products"] == []
    await hass.services.async_call(
        "recipe_keeper",
        "save_shopping_settings",
        {**account, "settings": preset},
        blocking=True,
        return_response=True,
    )
    invalid = {
        **settings,
        "products": [
            {"name": "Canned chickpeas", "package": ""},
            {"name": "Chicken broth", "unit": "unknown"},
        ],
    }
    with pytest.raises(HomeAssistantError) as error:
        await hass.services.async_call(
            "recipe_keeper",
            "save_shopping_settings",
            {**account, "settings": invalid},
            blocking=True,
            return_response=True,
        )
    assert str(error.value).splitlines() == [
        "“Canned chickpeas” · Sold as · Choose how this item is sold.",
        "“Chicken broth” · Package amount unit · Choose a package unit.",
    ]
    settings["products"].append(settings["products"][0])
    with pytest.raises(HomeAssistantError, match="alias.*Low sodium chicken broth"):
        await hass.services.async_call(
            "recipe_keeper",
            "save_shopping_settings",
            {**account, "settings": settings},
            blocking=True,
            return_response=True,
        )
    assert len(entry.options["shopping_settings"]["products"]) + 1 == len(
        settings["products"]
    )


@pytest.mark.parametrize(
    ("date_field", "key_index", "suffix"),
    [
        ("dated_row_keys", 0, " (for Thursday, Oct 22; Monday, Oct 26)"),
        ("dated_ingredient_keys", 1, " (for Monday, Oct 26)"),
    ],
)
async def test_meal_dates_respect_the_requested_row_or_ingredient(
    hass: HomeAssistant,
    entry: MockConfigEntry,
    client: AsyncMock,
    date_field: str,
    key_index: int,
    suffix: str,
) -> None:
    data = await prepare(hass, entry, client)
    add = AsyncMock()
    hass.services.async_register("todo", "add_item", add)
    first, second, third = "a" * 64, "b" * 64, "c" * 64
    data["selected_keys"] = [first, second, third]
    client.preview.return_value["selected_items"] = [
        {"key": first, "text": "1 avocado", "date": "2026-10-22"},
        {"key": second, "text": "2 avocado", "date": "2026-10-26"},
        {"key": third, "text": "1 lemon", "date": "2026-10-21"},
    ]
    preview = await hass.services.async_call(
        "recipe_keeper",
        "preview_shopping_quantities",
        {
            key: data[key]
            for key in ("config_entry_id", "start_date", "end_date", "selected_keys")
        },
        blocking=True,
        return_response=True,
    )
    row, _ = preview["rows"]
    assert row["meal_date_suffix"] == " (for Thursday, Oct 22; Monday, Oct 26)"
    data["plan_revision"] = preview["revision"]
    with pytest.raises(HomeAssistantError, match="Shopping rows changed"):
        await invoke(hass, {**data, "dated_row_keys": [second]})
    add.assert_not_awaited()

    result = await invoke(
        hass, {**data, date_field: [data["selected_keys"][key_index]]}
    )
    assert result["added_keys"] == [first, second, third]
    assert [call.args[0].data["item"] for call in add.await_args_list] == [
        "Avocado — 3" + suffix,
        "1 Bag of lemons",
    ]
    with pytest.raises(HomeAssistantError, match="already used"):
        await invoke(hass, data)
    assert add.await_count == 2


async def test_raw_import_dates_only_the_requested_ingredient(
    hass: HomeAssistant, entry: MockConfigEntry, client: AsyncMock
) -> None:
    data = await prepare(hass, entry, client)
    add = AsyncMock()
    hass.services.async_register("todo", "add_item", add)
    first, second = "a" * 64, "b" * 64
    data["selected_keys"] = [first, second]
    client.preview.return_value["selected_items"] = [
        {"key": first, "text": "1 avocado", "date": "2026-10-22"},
        {"key": second, "text": "1 lemon", "date": "2026-10-26"},
    ]
    with pytest.raises(HomeAssistantError, match="ingredients with meal dates changed"):
        await invoke(hass, {**data, "dated_ingredient_keys": ["c" * 64]})
    add.assert_not_awaited()

    assert (await invoke(hass, {**data, "dated_ingredient_keys": [first]}))[
        "added_keys"
    ] == [first, second]
    assert [call.args[0].data["item"] for call in add.await_args_list] == [
        "1 Avocado (for Thursday, Oct 22)",
        "1 Lemon",
    ]


async def test_cilantro_grouping_override_is_used_for_preview_and_import(
    hass: HomeAssistant, entry: MockConfigEntry, client: AsyncMock
) -> None:
    data = await prepare(hass, entry, client)
    add = AsyncMock()
    hass.services.async_register("todo", "add_item", add)
    first, second = "a" * 64, "b" * 64
    data["selected_keys"] = [first, second]
    client.preview.return_value["selected_items"] = [
        {"key": first, "text": "1/2 cup fresh cilantro, chopped", "date": START},
        {"key": second, "text": "1/2 cup chopped cilantro", "date": END},
    ]
    settings = await hass.services.async_call(
        "recipe_keeper",
        "get_shopping_settings",
        {"config_entry_id": entry.entry_id},
        blocking=True,
        return_response=True,
    )
    settings.pop("store_catalogs")
    hass.config_entries.async_update_entry(
        entry,
        options={
            **entry.options,
            "shopping_settings": {**settings, "combine": False},
        },
    )
    overrides = {first: True, second: True}
    preview = await hass.services.async_call(
        "recipe_keeper",
        "preview_shopping_quantities",
        {
            **{
                key: data[key]
                for key in (
                    "config_entry_id",
                    "start_date",
                    "end_date",
                    "selected_keys",
                )
            },
            "combine_overrides": overrides,
        },
        blocking=True,
        return_response=True,
    )
    (row,) = preview["rows"]
    assert row["needed"] == "1 cup"
    assert row["keys"] == [first, second]
    assert row["text"] == "1 bunch of fresh cilantro"
    with pytest.raises(HomeAssistantError, match="Shopping quantities changed"):
        await invoke(hass, {**data, "plan_revision": preview["revision"]})
    add.assert_not_awaited()

    result = await invoke(
        hass,
        {
            **data,
            "plan_revision": preview["revision"],
            "combine_overrides": overrides,
            "dated_ingredient_keys": [second],
        },
    )
    assert result["added_keys"] == [first, second]
    assert add.await_args.args[0].data["item"] == (
        "1 Bunch of fresh cilantro (for Monday, Oct 26)"
    )
    assert add.await_count == 1


async def test_provider_failure_is_safe_and_survives_new_import(
    hass: HomeAssistant,
    entry: MockConfigEntry,
    client: AsyncMock,
    caplog: pytest.LogCaptureFixture,
) -> None:
    data = await prepare(hass, entry, client)
    error = HomeAssistantError("private provider payload")
    error.__cause__ = RuntimeError("POST /private → 403: confidential")
    add = AsyncMock(side_effect=error)
    hass.services.async_register("todo", "add_item", add)
    result = await invoke(hass, data)
    assert "HTTP 403" in result["detail"]
    assert result["detail"] in caplog.text
    assert "item 1 of 2" in caplog.text
    assert "private" not in result["detail"]
    assert "confidential" not in caplog.text
    assert "private provider payload" not in caplog.text
    entry.runtime_data.importer = ShoppingImporter(hass, entry.entry_id)
    client.preview.return_value["selected_items"] = [{"key": "k1", "text": "2 carrots"}]
    replay = await invoke(
        hass, {**data, "import_id": str(uuid4()), "selected_keys": ["k1"]}
    )
    assert replay["detail"] == result["detail"]
    assert replay["uncertain_keys"] == ["k1"]
    add.assert_awaited_once()
