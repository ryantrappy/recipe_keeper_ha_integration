"""Persist explicit to-do imports and hold additions whose outcome is unknown."""

import asyncio
import hashlib
import json
import logging
from pathlib import Path

from homeassistant.core import CoreState
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.util.file import write_utf8_file_atomic

from ._vendor.recipe_keeper_client.shopping_plan import (
    build_plan,
    meal_date_suffix,
    plan_revision,
    shopping_settings,
)
from .const import CONF_SHOPPING_SETTINGS, DOMAIN
from .sync_errors import http_status

_LOGGER = logging.getLogger(__name__)


def add_failure(error: Exception) -> str:
    """Keep item names and raw provider errors out of Home Assistant logs."""
    status = http_status(error)
    if status:
        hint = {
            401: "Reconnect the shopping list integration.",
            403: "Check permissions for the selected list.",
            422: "The provider rejected the item. Check its format.",
            429: "The provider is rate limiting requests.",
        }.get(status, "Check the shopping list provider.")
        reason = f"HTTP {status}. {hint}"
    elif isinstance(error, TimeoutError) or isinstance(error.__cause__, TimeoutError):
        reason = "The list did not respond in time."
    elif isinstance(error, ServiceValidationError):
        reason = "The list rejected the item. Check the list and item format."
    elif isinstance(error, OSError) or isinstance(error.__cause__, OSError):
        reason = "Check the connection to the shopping list provider."
    else:
        reason = "Check the selected list integration in Settings → System → Logs."
    return f"Adding a shopping list item failed ({type(error).__name__}). {reason}"


class ImportLedger:
    """Require a durable commit; HA Store intentionally suppresses write failures."""

    def __init__(self, hass, entry_id: str) -> None:
        self.hass = hass
        self.path = Path(hass.config.path(".storage", f"{DOMAIN}.{entry_id}.imports"))

    def _load(self) -> dict:
        try:
            raw = self.path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return {"items": {}, "imports": {}}
        record = json.loads(raw)
        if record["version"] != 1:
            raise ValueError("Unsupported import ledger version")
        data = record["data"]
        if not isinstance(data["items"], dict) or not isinstance(data["imports"], dict):
            raise ValueError("Invalid import ledger")
        return data

    async def async_load(self) -> dict:
        try:
            return await self.hass.async_add_executor_job(self._load)
        except (OSError, ValueError, KeyError, TypeError):
            raise HomeAssistantError(
                "Shopping import ledger unavailable; restore it from backup"
            ) from None

    def _save(self, data: dict) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        write_utf8_file_atomic(
            str(self.path), json.dumps({"version": 1, "data": data}), private=True
        )

    async def async_save(self, data: dict) -> None:
        job = self.hass.async_add_executor_job(self._save, data)
        try:
            await asyncio.shield(job)
        except asyncio.CancelledError:
            # Keep the import lock until the atomic write actually finishes.
            await job
            raise


class ShoppingImporter:
    def __init__(self, hass, entry_id: str) -> None:
        self.hass = hass
        self.store = ImportLedger(hass, entry_id)
        self.lock = asyncio.Lock()
        self.ledger = None
        self.closed = False

    def stop(self) -> None:
        self.closed = True

    async def close(self) -> None:
        self.stop()
        async with self.lock:
            pass

    async def import_items(
        self,
        coordinator,
        call,
        start,
        end,
        selected_keys: list[str],
        todo_entity: str,
        import_id: str,
        acknowledge_issues: bool,
        *,
        plan_token: str | None = None,
        dated_row_keys: list[str] | None = None,
        dated_ingredient_keys: list[str] | None = None,
        combine_overrides: dict[str, bool] | None = None,
    ) -> dict:
        dated_keys = set(dated_row_keys or [])
        dated_ingredients = set(dated_ingredient_keys or [])
        if combine_overrides and not plan_token:
            raise ServiceValidationError(
                "Preview shopping quantities before changing grouping"
            )
        if dated_keys and not plan_token:
            raise ServiceValidationError(
                "Preview shopping quantities before adding dates"
            )
        fingerprint = hashlib.sha256(
            json.dumps(
                [
                    str(start),
                    str(end),
                    sorted(selected_keys),
                    todo_entity,
                    acknowledge_issues,
                    *([plan_token] if plan_token else []),
                    *(
                        [{"combine_overrides": sorted(combine_overrides.items())}]
                        if combine_overrides
                        else []
                    ),
                    *([sorted(dated_keys)] if dated_keys else []),
                    *(
                        [{"dated_ingredient_keys": sorted(dated_ingredients)}]
                        if dated_ingredients
                        else []
                    ),
                ]
            ).encode()
        ).hexdigest()
        async with self.lock:
            if self.closed or self.hass.state is CoreState.stopping:
                raise ServiceValidationError("Shopping importer is stopping")
            # Reload after any failed save; never trust uncommitted in-memory progress.
            self.ledger = await self.store.async_load()
            previous = self.ledger["imports"].get(import_id)
            if previous:
                if previous["fingerprint"] != fingerprint:
                    raise ServiceValidationError(
                        "Import ID was already used for a different request"
                    )
                result = previous["result"]
                if result["state"] == "pending":
                    result["state"] = (
                        "uncertain" if result["uncertain_keys"] else "interrupted"
                    )
                    await self.store.async_save(self.ledger)
                return result
            await coordinator.async_refresh()
            if not coordinator.is_fresh:
                raise ServiceValidationError(
                    "Cloud data is stale; shopping import stopped"
                )
            preview = await coordinator.client.preview(
                start,
                end,
                coordinator.entry.options.get("pantry_staples", []),
                selected_keys,
            )
            if preview["issues"] and not acknowledge_issues:
                raise ServiceValidationError(
                    "Preview has issues; review them before importing available items"
                )
            state = self.hass.states.get(todo_entity)
            if state is None or state.state in ("unknown", "unavailable"):
                _LOGGER.warning(
                    "Shopping import stopped: selected to-do list is unavailable"
                )
                raise ServiceValidationError("Selected to-do list is unavailable")
            if not int(state.attributes.get("supported_features", 0)) & 1:
                _LOGGER.warning(
                    "Shopping import stopped: the list does not support adding items"
                )
                raise ServiceValidationError(
                    "Selected to-do list does not support adding items"
                )
            items = preview["selected_items"]
            if dated_ingredients - {item["key"] for item in items if item.get("date")}:
                raise ServiceValidationError(
                    "Selected ingredients with meal dates changed. "
                    "Refresh the meal plan."
                )
            if plan_token:
                settings = await self.hass.async_add_executor_job(
                    shopping_settings,
                    coordinator.entry.options.get(CONF_SHOPPING_SETTINGS),
                )
                rows = await self.hass.async_add_executor_job(
                    build_plan, items, settings, combine_overrides
                )
                if (
                    not settings.enabled
                    or plan_revision(rows, preview["issues"]) != plan_token
                ):
                    raise ServiceValidationError(
                        "Shopping quantities changed. Preview again."
                    )
                dated_rows = {
                    row["keys"][0]: row for row in rows if row["keys"][0] in dated_keys
                }
                if dated_keys != dated_rows.keys():
                    raise ServiceValidationError(
                        "Shopping rows changed. Preview again."
                    )
                for row in dated_rows.values():
                    if not meal_date_suffix(row):
                        raise ServiceValidationError(
                            "Selected row has no planned meal date"
                        )
                for row in rows:
                    status = [
                        self.ledger["items"].get(todo_entity + ":" + key)
                        for key in row["keys"]
                    ]
                    if any(status) and not all(status):
                        raise ServiceValidationError(
                            "A combined row includes previously imported ingredients. "
                            "Uncheck those source lines and preview again."
                        )
            else:
                rows = [
                    {**item, "keys": [item["key"]], "sources": [item]} for item in items
                ]
            for row in rows:
                sources = row["sources"]
                if row["keys"][0] not in dated_keys:
                    sources = [
                        item for item in sources if item["key"] in dated_ingredients
                    ]
                text = row["text"]
                for index, char in enumerate(text):
                    if char.isalpha():
                        text = text[:index] + char.upper() + text[index + 1 :]
                        break
                row["text"] = text + meal_date_suffix({"sources": sources})
            result = {
                "import_id": import_id,
                "state": "pending",
                "added_keys": [],
                "skipped_keys": [],
                "uncertain_keys": [],
                "not_attempted_keys": [item["key"] for item in items],
            }
            self.ledger["imports"][import_id] = {
                "fingerprint": fingerprint,
                "planned_keys": list(result["not_attempted_keys"]),
                "result": result,
            }
            await self.store.async_save(self.ledger)
            for position, item in enumerate(rows, 1):
                if self.closed or self.hass.state is CoreState.stopping:
                    result["state"] = (
                        "uncertain" if result["uncertain_keys"] else "interrupted"
                    )
                    await self.store.async_save(self.ledger)
                    return result
                pending = []
                for key in item["keys"]:
                    identity = todo_entity + ":" + key
                    result["not_attempted_keys"].remove(key)
                    previous_item = self.ledger["items"].get(identity)
                    if previous_item:
                        bucket = (
                            "skipped_keys"
                            if previous_item == "added"
                            else "uncertain_keys"
                        )
                        result[bucket].append(key)
                        if bucket == "uncertain_keys" and (
                            detail := self.ledger.get("failures", {}).get(identity)
                        ):
                            result.setdefault("detail", detail)
                    else:
                        pending.append((key, identity))
                        self.ledger["items"][identity] = "pending"
                        result["uncertain_keys"].append(key)
                if not pending:
                    continue
                await self.store.async_save(self.ledger)
                try:
                    async with asyncio.timeout(45):
                        await self.hass.services.async_call(
                            "todo",
                            "add_item",
                            {"entity_id": todo_entity, "item": item["text"]},
                            blocking=True,
                            context=call.context,
                        )
                except asyncio.CancelledError:
                    # The committed pending marker blocks replay after cancellation.
                    raise
                except Exception as exc:
                    detail = add_failure(exc)
                    _LOGGER.warning(
                        "Shopping import stopped at item %d of %d. %s",
                        position,
                        len(rows),
                        detail,
                    )
                    result["detail"] = detail
                    for _, identity in pending:
                        self.ledger["items"][identity] = "uncertain"
                        self.ledger.setdefault("failures", {})[identity] = detail
                    result["state"] = "uncertain"
                    await self.store.async_save(self.ledger)
                    return result
                for key, identity in pending:
                    self.ledger["items"][identity] = "added"
                    result["uncertain_keys"].remove(key)
                    result["added_keys"].append(key)
                await self.store.async_save(self.ledger)
            result["state"] = "uncertain" if result["uncertain_keys"] else "complete"
            await self.store.async_save(self.ledger)
            return result
