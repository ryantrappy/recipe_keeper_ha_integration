"""Response actions for recipes, meal plans, reviewed imports, and cloud edits."""

import sqlite3
from datetime import date
from functools import partial
from uuid import UUID

import probatio as vol
from homeassistant.core import SupportsResponse, callback
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers import service
from pydantic import ValidationError

from ._vendor.recipe_keeper_client.cloud_backend import CacheUnavailable, SyncBusy
from ._vendor.recipe_keeper_client.cloud_edits import (
    EditConflict,
    EditingDisabled,
    EntityNotFound,
)
from ._vendor.recipe_keeper_client.cloud_protocol import ProbeError
from ._vendor.recipe_keeper_client.models import (
    DeleteRequest,
    MealCreateRequest,
    MealUpdateRequest,
    RecipeCreateRequest,
    RecipeUpdateRequest,
)
from ._vendor.recipe_keeper_client.shopping import SelectionChangedError, update_staples
from ._vendor.recipe_keeper_client.shopping_plan import (
    available_store_catalogs,
    build_plan,
    ingredient_details,
    load_store_catalog,
    meal_date_suffix,
    plan_revision,
    shopping_settings,
)
from .automation_services import ACTION_NAMES, async_setup_automation_services
from .const import (
    CONF_ALLOW_EDITS,
    CONF_PANTRY_STAPLES,
    CONF_SHOPPING_SETTINGS,
    CONF_SHOW_SKYLIGHT,
    CONF_TODO_ENTITY,
    DOMAIN,
)
from .skylight_sync import SkylightPublisher, frames

ENTRY = {vol.Required("config_entry_id"): str}
RANGE = {vol.Required("start_date"): cv.date, vol.Required("end_date"): cv.date}
OPERATION = {vol.Required("operation_id"): str}
COMBINE_OVERRIDES = vol.All({vol.Match(r"^[0-9a-f]{64}$"): bool}, vol.Length(max=10000))
SERVICE_NAMES = (
    "refresh",
    "get_accounts",
    "get_skylight_frames",
    "preview_skylight_sync",
    "publish_skylight_meals",
    "set_default_shopping_list",
    "get_shopping_settings",
    "save_shopping_settings",
    "preview_shopping_quantities",
    "add_pantry_staple",
    "remove_pantry_staple",
    "search_recipes",
    "get_recipe",
    "get_recipe_photo",
    "get_meal_plan",
    "get_sync_snapshot",
    "preview_ingredients",
    "import_ingredients",
    "get_editing_view",
    "get_edit_operation",
    "reconcile_edit",
    "create_recipe",
    "update_recipe",
    "delete_recipe",
    "create_meal",
    "update_meal",
    "delete_meal",
    *ACTION_NAMES,
)


def date_range(data: dict) -> tuple[date, date]:
    start, end = data["start_date"], data["end_date"]
    if end < start or (end - start).days > 365 or end == date.max:
        raise ServiceValidationError("Use an ordered range of at most 366 days")
    return start, end


async def handle(hass, action: str, call) -> dict:
    if action == "get_skylight_frames":
        return {
            "frames": [
                {"id": key, "name": frame.get("frame_name") or str(frame["frame_id"])}
                for key, frame in frames(hass).items()
            ]
        }
    if action == "get_accounts":
        has_frames = bool(frames(hass))
        return {
            "accounts": [
                {
                    "config_entry_id": entry.entry_id,
                    "title": entry.title,
                    "shopping_settings": {
                        key: entry.options.get(CONF_SHOPPING_SETTINGS, {}).get(
                            key, default
                        )
                        for key, default in (
                            ("enabled", True),
                            ("hide_staples", False),
                            ("combine", True),
                        )
                    },
                    "show_skylight": has_frames
                    and entry.options.get(CONF_SHOW_SKYLIGHT, True),
                    "allow_edits": entry.options.get(CONF_ALLOW_EDITS, False),
                    "todo_entity": entry.options.get(CONF_TODO_ENTITY),
                    "pantry_staples": list(entry.options.get(CONF_PANTRY_STAPLES, [])),
                }
                for entry in hass.config_entries.async_entries(DOMAIN)
                if entry.state.value == "loaded"
            ]
        }
    entry = service.async_get_config_entry(hass, DOMAIN, call.data["config_entry_id"])
    if action == "set_default_shopping_list":
        todo_entity = call.data["todo_entity"]
        if hass.states.get(todo_entity) is None:
            raise ServiceValidationError("Choose an existing shopping list")
        hass.config_entries.async_update_entry(
            entry, options={**entry.options, CONF_TODO_ENTITY: todo_entity}
        )
        return {"todo_entity": todo_entity}
    if action in ("add_pantry_staple", "remove_pantry_staple"):
        try:
            staples = update_staples(
                entry.options.get(CONF_PANTRY_STAPLES, []),
                call.data["ingredient"],
                remove=action == "remove_pantry_staple",
            )
        except ValueError:
            raise ServiceValidationError(
                "Use at most 500 pantry staples, each up to 100 characters"
            ) from None
        hass.config_entries.async_update_entry(
            entry, options={**entry.options, CONF_PANTRY_STAPLES: list(staples)}
        )
        return {"pantry_staples": list(staples)}
    if action == "get_shopping_settings":
        try:
            return await hass.async_add_executor_job(
                shopping_settings_response,
                entry.options.get(CONF_SHOPPING_SETTINGS),
                call.data.get("store"),
            )
        except (ValueError, FileNotFoundError) as exc:
            raise ServiceValidationError(
                "Could not load the store catalog. Check its name and product data."
            ) from exc
    if action == "save_shopping_settings":
        submitted = {
            key: value
            for key, value in call.data["settings"].items()
            if key != "store_catalogs"
        }
        try:
            settings = await hass.async_add_executor_job(shopping_settings, submitted)
            settings = settings.model_dump()
        except ValidationError as exc:
            raise ServiceValidationError(
                shopping_validation_message(submitted, exc)
            ) from None
        hass.config_entries.async_update_entry(
            entry, options={**entry.options, CONF_SHOPPING_SETTINGS: settings}
        )
        return settings
    coordinator = entry.runtime_data
    client = coordinator.client
    data = call.data
    if action in ("preview_skylight_sync", "publish_skylight_meals"):
        return await hass.data[f"{DOMAIN}_skylight"].run(
            coordinator,
            *date_range(data),
            data["skylight_entry_id"],
            data.get("revision"),
            data.get("retry_missing", False),
        )
    try:
        if action == "refresh":
            await coordinator.async_refresh()
            result = {
                "recipes": coordinator.data.get("recipes"),
                "meals": coordinator.data.get("meals"),
            }
        elif action == "search_recipes":
            result = await client.search(data["query"], data["limit"], data["offset"])
        elif action == "get_recipe":
            recipe = await client.recipe(data["recipe_id"])
            if recipe is None:
                raise ServiceValidationError("Recipe not found")
            result = {"recipe": recipe}
        elif action == "get_recipe_photo":
            result = {"photo": await client.recipe_photo(data["recipe_id"])}
        elif action == "get_meal_plan":
            result = await client.meals(*date_range(data))
        elif action == "get_sync_snapshot":
            result = await client.sync_snapshot()
            return {**result, "stale": result["stale"] or not coordinator.is_fresh}
        elif action == "preview_ingredients":
            result = await client.preview(
                *date_range(data),
                entry.options.get(CONF_PANTRY_STAPLES, []),
                data.get("selected_keys"),
            )
            if data.get("include_shopping_details"):
                settings = await hass.async_add_executor_job(
                    shopping_settings, entry.options.get(CONF_SHOPPING_SETTINGS)
                )
                details = await hass.async_add_executor_job(
                    ingredient_details, result["items"], settings
                )
                result = {**result, "shopping_details": details}
        elif action == "preview_shopping_quantities":
            preview = await client.preview(
                *date_range(data),
                entry.options.get(CONF_PANTRY_STAPLES, []),
                data["selected_keys"],
            )
            settings = await hass.async_add_executor_job(
                shopping_settings, entry.options.get(CONF_SHOPPING_SETTINGS)
            )
            if not settings.enabled:
                raise ServiceValidationError("Enable shopping quantities in settings")
            rows = await hass.async_add_executor_job(
                build_plan,
                preview["selected_items"],
                settings,
                data.get("combine_overrides"),
            )
            result = {
                "rows": [
                    {**row, "meal_date_suffix": meal_date_suffix(row)} for row in rows
                ],
                "revision": plan_revision(rows, preview["issues"]),
                "show_sources": settings.show_sources,
            }
        elif action == "import_ingredients":
            todo_entity = data.get("todo_entity") or entry.options.get(CONF_TODO_ENTITY)
            if not todo_entity:
                raise ServiceValidationError(
                    "Select a to-do list in the action or Configure options"
                )
            import_id = str(UUID(data["import_id"]))
            result = await coordinator.importer.import_items(
                coordinator,
                call,
                *date_range(data),
                data["selected_keys"],
                todo_entity,
                import_id,
                data["acknowledge_issues"],
                plan_token=data.get("plan_revision"),
                dated_row_keys=data.get("dated_row_keys", []),
                dated_ingredient_keys=data.get("dated_ingredient_keys", []),
                combine_overrides=data.get("combine_overrides"),
            )
        elif action == "get_editing_view":
            result = await client.view(data["entity_type"].title(), data["entity_id"])
        elif action == "get_edit_operation":
            result = await client.operation(str(UUID(data["operation_id"])))
            if result is None:
                raise ServiceValidationError("Operation not found")
        elif action == "reconcile_edit":
            result = await client.reconcile(str(UUID(data["operation_id"])))
            await coordinator.async_refresh()
        else:
            if (
                entry.options.get(CONF_ALLOW_EDITS, False) is not True
                or client.allow_edits is not True
            ):
                raise ServiceValidationError(
                    "Enable Allow editing Recipe Keeper in Configure first"
                )
            operation, kind = action.split("_", 1)
            model = {
                ("create", "recipe"): RecipeCreateRequest,
                ("update", "recipe"): RecipeUpdateRequest,
                ("delete", "recipe"): DeleteRequest,
                ("create", "meal"): MealCreateRequest,
                ("update", "meal"): MealUpdateRequest,
                ("delete", "meal"): DeleteRequest,
            }[operation, kind]
            body = {"operation_id": data["operation_id"]}
            if operation != "create":
                body["revision"] = data["revision"]
            if operation != "delete":
                body["changes"] = data["changes"]
            request = model.model_validate(body)
            result = await client.edit(
                kind.title(),
                operation,
                str(request.operation_id),
                request.changes.model_dump(mode="json", exclude_unset=True)
                if operation != "delete"
                else {},
                entity_id=data.get(kind + "_id"),
                expected_revision=body.get("revision"),
            )
            await coordinator.async_refresh()
    except ValidationError:
        raise ServiceValidationError(
            "Invalid edit fields; check the action documentation"
        ) from None
    except (
        EditingDisabled,
        EditConflict,
        EntityNotFound,
        SelectionChangedError,
        SyncBusy,
        ValueError,
    ) as exc:
        raise ServiceValidationError(str(exc)) from None
    except (CacheUnavailable, ProbeError, OSError, sqlite3.Error):
        raise HomeAssistantError(
            "Cloud or cache unavailable; inspect the operation before retrying"
        ) from None
    return {
        **result,
        "stale": not coordinator.is_fresh,
        "last_successful_sync_at": coordinator.data.get("last_successful_sync_at"),
    }


def shopping_validation_message(submitted: dict, error: ValidationError) -> str:
    labels = {
        "name": "Shopping name",
        "aliases": "Aliases",
        "size": "Amount per package",
        "unit": "Package amount unit",
        "package": "Sold as",
        "source": "Store listing",
        "conversions": "Recipe amounts per package",
    }
    messages = []
    products = submitted.get("products")
    for issue in error.errors(include_input=False, include_url=False):
        path = issue["loc"]
        message = issue["msg"].removeprefix("Value error, ")
        if len(path) >= 2 and path[0] == "products" and isinstance(products, list):
            index = path[1]
            product = products[index]
            name = product.get("name") if isinstance(product, dict) else None
            group = f"“{name}”" if name else f"Ingredient group {index + 1}"
            field = labels.get(path[2]) if len(path) >= 3 else None
            if field == "Sold as" and issue["type"] == "literal_error":
                message = "Choose how this item is sold."
            if field == "Package amount unit" and issue["type"] == "literal_error":
                message = "Choose a package unit."
            message = " · ".join(part for part in (group, field, message) if part)
        messages.append(message)
    return "\n".join(messages)


def shopping_settings_response(saved: dict | None, store: str | None) -> dict:
    settings = shopping_settings(saved).model_dump()
    if store is not None:
        settings["products"] = [
            product.model_dump() for product in load_store_catalog(store).products
        ]
    return {**settings, "store_catalogs": available_store_catalogs()}


@callback
def async_setup_services(hass) -> None:
    if hass.services.has_service(DOMAIN, "get_accounts"):
        return
    async_setup_automation_services(hass)
    if f"{DOMAIN}_skylight" not in hass.data:
        hass.data[f"{DOMAIN}_skylight"] = SkylightPublisher(hass)
    skylight = {
        **ENTRY,
        **RANGE,
        vol.Optional("retry_missing"): bool,
        vol.Required("skylight_entry_id"): vol.All(str, vol.Length(min=1, max=128)),
    }
    schemas = {
        "get_skylight_frames": {},
        "preview_skylight_sync": skylight,
        "publish_skylight_meals": {
            **skylight,
            vol.Required("revision"): vol.Match(r"^[0-9a-f]{64}$"),
        },
        "refresh": ENTRY,
        "get_accounts": {},
        "get_shopping_settings": {**ENTRY, vol.Optional("store"): str},
        "save_shopping_settings": {**ENTRY, vol.Required("settings"): dict},
        "preview_shopping_quantities": {
            **ENTRY,
            **RANGE,
            vol.Optional("combine_overrides"): COMBINE_OVERRIDES,
            vol.Required("selected_keys"): vol.All([str], vol.Length(max=10000)),
        },
        "set_default_shopping_list": {
            **ENTRY,
            vol.Required("todo_entity"): cv.entity_domain("todo"),
        },
        **{
            name: {
                **ENTRY,
                vol.Required("ingredient"): vol.All(
                    str, str.strip, vol.Length(min=1, max=100)
                ),
            }
            for name in ("add_pantry_staple", "remove_pantry_staple")
        },
        "search_recipes": {
            **ENTRY,
            vol.Optional("query", default=""): vol.All(str, vol.Length(max=200)),
            vol.Optional("limit", default=25): vol.All(
                vol.Coerce(int), vol.Range(min=1, max=100)
            ),
            vol.Optional("offset", default=0): vol.All(
                vol.Coerce(int), vol.Range(min=0)
            ),
        },
        "get_recipe": {**ENTRY, vol.Required("recipe_id"): str},
        "get_recipe_photo": {
            **ENTRY,
            vol.Required("recipe_id"): vol.All(str, vol.Length(min=1, max=200)),
        },
        "get_meal_plan": {**ENTRY, **RANGE},
        "get_sync_snapshot": ENTRY,
        "preview_ingredients": {
            **ENTRY,
            **RANGE,
            vol.Optional("include_shopping_details"): bool,
            vol.Optional("selected_keys"): vol.All([str], vol.Length(max=10000)),
        },
        "import_ingredients": {
            **ENTRY,
            **RANGE,
            vol.Optional("combine_overrides"): COMBINE_OVERRIDES,
            vol.Required("import_id"): str,
            vol.Optional("plan_revision"): vol.Match(r"^[0-9a-f]{64}$"),
            vol.Optional("dated_row_keys"): vol.All(
                [vol.Match(r"^[0-9a-f]{64}$")], vol.Length(max=10000)
            ),
            vol.Optional("dated_ingredient_keys"): vol.All(
                [vol.Match(r"^[0-9a-f]{64}$")], vol.Length(max=10000)
            ),
            vol.Required("selected_keys"): vol.All([str], vol.Length(max=10000)),
            vol.Optional("todo_entity"): cv.entity_domain("todo"),
            vol.Optional("acknowledge_issues", default=False): bool,
        },
        "get_editing_view": {
            **ENTRY,
            vol.Required("entity_type"): vol.In(("recipe", "meal")),
            vol.Required("entity_id"): str,
        },
        "get_edit_operation": {**ENTRY, **OPERATION},
        "reconcile_edit": {**ENTRY, **OPERATION},
    }
    for kind in ("recipe", "meal"):
        for operation in ("create", "update", "delete"):
            schema = {**ENTRY, **OPERATION}
            if operation != "create":
                schema.update(
                    {vol.Required(kind + "_id"): str, vol.Required("revision"): str}
                )
            if operation != "delete":
                schema[vol.Required("changes")] = dict
            schemas[operation + "_" + kind] = schema
    for name, schema in schemas.items():
        register = (
            service.async_register_admin_service
            if name.startswith(("create_", "update_", "delete_"))
            or name
            in (
                "import_ingredients",
                "publish_skylight_meals",
                "preview_skylight_sync",
                "get_skylight_frames",
                "add_pantry_staple",
                "remove_pantry_staple",
                "set_default_shopping_list",
                "save_shopping_settings",
            )
            else hass.services.async_register
        )
        if register == service.async_register_admin_service:
            register(
                hass,
                DOMAIN,
                name,
                partial(handle, hass, name),
                schema=vol.Schema(schema),
                supports_response=SupportsResponse.ONLY,
            )
        else:
            register(
                DOMAIN,
                name,
                partial(handle, hass, name),
                schema=vol.Schema(schema),
                supports_response=SupportsResponse.ONLY,
            )


@callback
def async_unload_services(hass) -> None:
    for name in SERVICE_NAMES:
        hass.services.async_remove(DOMAIN, name)
