"""Preview and publish Recipe Keeper meals to the installed Skylight integration."""

import asyncio
import hashlib
import json
import logging
from collections import defaultdict
from datetime import date, timedelta
from pathlib import Path
from typing import Any
from uuid import uuid4

from homeassistant.const import EVENT_HOMEASSISTANT_STOP
from homeassistant.core import CoreState, callback
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.util.file import write_utf8_file_atomic

from .const import DOMAIN
from .sync_errors import http_status

_LOGGER = logging.getLogger(__name__)


class MissingID(ValueError):
    """The write response lacked a usable Skylight ID."""


def failure(stage: str, error: Exception) -> str:
    """Expose only known diagnostics. Skylight errors may include the request body."""
    status = http_status(error)
    if isinstance(error, MissingID):
        reason = "Skylight returned no usable ID. The write may have succeeded."
    elif isinstance(error, TimeoutError) or isinstance(error.__cause__, TimeoutError):
        reason = "The request timed out."
    elif type(error).__name__ == "SkylightAuthError":
        reason = "Authentication failed. Reconnect Skylight."
    elif status:
        code = str(status)
        reason = f"Skylight returned HTTP {code}. " + {
            "401": "Reconnect Skylight.",
            "403": "Check frame permissions.",
            "422": "Skylight rejected the submitted fields.",
            "429": "Wait before previewing again.",
        }.get(code, "Check Skylight availability and frame access.")
    elif isinstance(error, OSError):
        reason = "Check connectivity and Home Assistant storage."
    else:
        reason = "Check the integration versions and connection."
    diagnostic = f"{stage} failed ({type(error).__name__}). {reason}"
    _LOGGER.warning("Skylight sync: %s", diagnostic)
    return diagnostic


METHODS = (
    "get_meals",
    "get_recipes",
    "get_meal_categories",
    "create_recipe",
    "create_meal_sitting",
)


def frames(hass) -> dict:
    """Isolate the Skylight v3.1.0 runtime adapter."""
    entries = hass.data.get("skylight", {})
    return {
        entry.entry_id: data
        for entry in hass.config_entries.async_loaded_entries("skylight")
        if (data := entries.get(entry.entry_id))
        and data.get("frame_id")
        and all(callable(getattr(data.get("api"), name, None)) for name in METHODS)
    }


def records(document: dict) -> list[dict]:
    if not isinstance(document.get("data"), list) or (document.get("links") or {}).get(
        "next"
    ):
        raise ValueError("Incomplete Skylight response")
    return document["data"]


def response_id(document: dict) -> str:
    record = document.get("data", document) if isinstance(document, dict) else None
    if not isinstance(record, dict) or not record.get("id"):
        raise MissingID("Skylight did not return an ID")
    return str(record["id"])


def relationship(record: dict, key: str) -> str:
    value = (record.get("relationships") or {}).get(key)
    return str(((value or {}).get("data") or {}).get("id") or "")


def description(recipe: dict) -> str:
    fields = (
        ("Servings", "serving_size"),
        ("Ingredients", "ingredients"),
        ("Directions", "directions"),
        ("Notes", "notes"),
        ("Source", "source"),
    )
    return "\n\n".join(
        f"{label}\n{recipe[key]}" for label, key in fields if recipe.get(key)
    )


class SkylightPublisher:
    """Use an atomic journal to stop duplicate writes after an uncertain response."""

    def __init__(self, hass) -> None:
        self.hass = hass
        self.lock = asyncio.Lock()
        self.path = Path(hass.config.path(".storage", f"{DOMAIN}.skylight"))
        self.stopping = False
        hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STOP, self.stop)

    @callback
    def stop(self, _event) -> None:
        self.stopping = True

    def load(self) -> dict:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        if not isinstance(data, dict):
            raise ValueError("Invalid Skylight journal")
        return data

    def save(self, data: dict) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        write_utf8_file_atomic(str(self.path), json.dumps(data), private=True)

    async def persist(self, data: dict) -> None:
        job = self.hass.async_add_executor_job(self.save, data)
        try:
            await asyncio.shield(job)
        except asyncio.CancelledError:
            await job
            raise

    async def run(
        self,
        coordinator,
        start,
        end,
        target: str,
        revision: str | None,
        retry_missing: bool = False,
    ) -> dict:
        if (end - start).days > 30:
            raise ServiceValidationError(
                "Choose a range of at most 31 days for Skylight"
            )
        async with self.lock:
            stage = "Loading the sync journal"
            try:
                data = await self.hass.async_add_executor_job(self.load)
                frame = frames(self.hass).get(target)
                if not frame:
                    raise ServiceValidationError(
                        "Choose a compatible, loaded Skylight frame"
                    )
                stage = "Refreshing Recipe Keeper"
                await coordinator.async_refresh()
                snapshot = await coordinator.client.sync_snapshot()
                if (
                    not coordinator.is_fresh
                    or snapshot["stale"]
                    or not snapshot["complete"]
                ):
                    raise ServiceValidationError(
                        "Refresh Recipe Keeper before publishing to Skylight"
                    )
                first, last = start.isoformat(), end.isoformat()
                frame_id = str(frame["frame_id"])
                journal_key = json.dumps([snapshot["account_id"], frame_id])
                journal = data.setdefault(journal_key, {"recipes": {}, "meals": {}})
                api = frame["api"]
                stage = "Reading Skylight categories, recipes and meals"
                categories, cookbook, meals = await asyncio.gather(
                    api.get_meal_categories(frame_id),
                    api.get_recipes(frame_id),
                    read_meals(api, frame_id, start, end),
                )
                stage = "Comparing Skylight and Recipe Keeper records"
                rows, recipes = plan(
                    snapshot,
                    journal,
                    first,
                    last,
                    categories,
                    cookbook,
                    meals,
                    retry_missing,
                )
                token = hashlib.sha256(
                    json.dumps(
                        [journal_key, target, first, last, retry_missing, rows],
                        sort_keys=True,
                    ).encode()
                ).hexdigest()
                if revision is None:
                    return {"rows": rows, "revision": token}
                if token != revision:
                    raise ServiceValidationError(
                        "The meal plan changed. Preview Skylight sync again"
                    )
                if frames(self.hass).get(target) is not frame:
                    raise ServiceValidationError(
                        "The Skylight frame changed. Preview again"
                    )
                stage = "Saving publish progress"
                return await self.publish(api, frame_id, data, journal, rows, recipes)
            except ServiceValidationError:
                raise
            except Exception as exc:
                raise HomeAssistantError(
                    failure(stage, exc) + " Preview again before publishing."
                ) from None

    async def publish(
        self, api, frame_id: str, data: dict, journal: dict, rows: list, recipes: dict
    ) -> dict:
        added = 0
        for row in rows:
            if self.stopping or self.hass.state is CoreState.stopping:
                return {"added": added, "uncertain": None, "stopped": True}
            if row["status"] != "publish":
                continue
            recipe_key = row["recipe_key"]
            saved_recipe = journal["recipes"].get(recipe_key)
            recipe_id = row["recipe_id"] or (saved_recipe or {}).get("id")
            if not recipe_id:
                journal["recipes"][recipe_key] = {"id": None, "attempt": uuid4().hex}
                await self.persist(data)
                try:
                    recipe_id = await create_recipe(api, frame_id, recipes[recipe_key])
                except Exception as exc:
                    detail = failure("Creating the Skylight recipe", exc)
                    journal["recipes"][recipe_key]["detail"] = detail
                    await self.persist(data)
                    return {
                        "added": added,
                        "uncertain": row["title"],
                        "detail": detail,
                        "date": row["date"],
                    }
            journal["recipes"][recipe_key] = {"id": recipe_id}
            meal = {
                "id": None,
                "date": row["date"],
                "title": row["title"],
                "slot": row["slot"],
                "recipe_id": recipe_id,
            }
            journal["meals"][row["id"]] = meal
            await self.persist(data)
            try:
                meal["id"] = await schedule_dinner(api, frame_id, row, recipe_id)
            except Exception as exc:
                detail = failure("Scheduling Skylight dinner", exc)
                meal["detail"] = detail
                await self.persist(data)
                return {
                    "added": added,
                    "uncertain": row["title"],
                    "detail": detail,
                    "date": row["date"],
                }
            await self.persist(data)
            added += 1
        return {"added": added, "uncertain": None}


async def read_meals(api, frame_id: str, start: date, end: date) -> dict:
    """Convert the inclusive panel range to Skylight's exclusive date_max."""
    return await api.get_meals(
        frame_id, start.isoformat(), (end + timedelta(days=1)).isoformat()
    )


def meal_slots(meals: dict) -> dict:
    """Index both preview and read-back records by date and category."""
    occupied = defaultdict(list)
    for meal in records(meals):
        attrs = meal["attributes"]
        slot = relationship(meal, "meal_category") or str(
            attrs.get("meal_category_id") or ""
        )
        recipe_id = relationship(meal, "meal_recipe") or str(
            attrs.get("meal_recipe_id") or ""
        )
        dates = set(attrs.get("instances") or [])
        if not dates and (day := attrs.get("date") or attrs.get("starts_at")):
            dates.add(day[:10])
        if (
            not dates
            or not slot
            or (attrs.get("recurring") and not attrs.get("instances"))
        ):
            raise ValueError("Skylight meal lacks date or slot")
        for day in dates:
            occupied[date.fromisoformat(day[:10]).isoformat(), slot].append(
                (recipe_id, meal.get("id"))
            )

    return occupied


async def create_recipe(api, frame_id: str, body: dict) -> str:
    result = await api.create_recipe(frame_id, **body)
    try:
        return response_id(result)
    except MissingID:
        cookbook = records(await api.get_recipes(frame_id))
        matches = [
            recipe
            for recipe in cookbook
            if recipe["attributes"]["summary"].strip().casefold()
            == body["summary"].strip().casefold()
        ]
        if (
            len(matches) != 1
            or (matches[0]["attributes"].get("description") or "")
            != body["description"]
        ):
            raise
        return response_id(matches[0])


async def schedule_dinner(api, frame_id: str, row: dict, recipe_id: str) -> str | None:
    day = row["date"]
    slot = row["slot"]
    result = await api.create_meal_sitting(
        frame_id, date=day, meal_category_id=slot, recipe_id=recipe_id
    )
    try:
        return response_id(result)
    except MissingID:
        scheduled_date = date.fromisoformat(day)
        meals = await read_meals(api, frame_id, scheduled_date, scheduled_date)
        matches = meal_slots(meals)[day, slot]
        if len(matches) != 1 or matches[0][0] != recipe_id:
            raise
        return matches[0][1]


def plan(
    snapshot: dict,
    journal: dict,
    first: str,
    last: str,
    categories: dict,
    cookbook: dict,
    meals: dict,
    retry_missing: bool = False,
) -> tuple[list, dict]:
    slots = defaultdict(list)
    for category in records(categories):
        slots[category["attributes"]["label"].strip().casefold()].append(
            str(category["id"])
        )
    by_title = defaultdict(list)
    by_id = {}
    for recipe in records(cookbook):
        attrs = recipe["attributes"]
        by_title[attrs["summary"].strip().casefold()].append(recipe)
        by_id[str(recipe["id"])] = recipe
    occupied = meal_slots(meals)

    rows = []
    recipes: dict[str, Any] = {}
    blocked = bool(snapshot["unresolved_operations"])
    active = {meal["id"]: meal for meal in snapshot["meals"]}
    for meal_id, prior in journal["meals"].items():
        meal = active.get(meal_id)
        if first <= prior["date"] <= last and (
            not meal or not first <= meal["date"] <= last
        ):
            rows.append(
                {
                    "id": meal_id,
                    "date": prior["date"],
                    "title": prior["title"],
                    "status": "review",
                    "message": (
                        "Previously published meal moved or disappeared. "
                        "Review in Skylight."
                    ),
                }
            )
    claimed = {(prior["date"], prior["slot"]) for prior in journal["meals"].values()}
    reserved_titles = {}
    for meal in sorted(active.values(), key=lambda meal: (meal["date"], meal["id"])):
        if not first <= meal["date"] <= last:
            continue
        title = meal["title"]
        row = {
            "id": meal["id"],
            "title": title,
            "date": meal["date"],
            "status": "review",
        }
        rows.append(row)
        options = slots["dinner"]
        if blocked:
            row["message"] = "Recipe Keeper has an unresolved cloud edit."
        elif meal["match"] != "matched" or not meal["recipe"]:
            row["message"] = "This meal needs a unique Recipe Keeper recipe."
        elif len(options) != 1:
            row["message"] = "Skylight needs exactly one category named Dinner."
        else:
            recipe = meal["recipe"]
            key = recipe["id"]
            slot = options[0]
            slot_key = meal["date"], slot
            name = recipe["title"].strip().casefold()
            existing = by_title[name]
            saved = journal["recipes"].get(key)
            recipe_id = saved["id"] if saved else None
            prior = journal["meals"].get(meal["id"])
            recipe_body = {
                "meal_category_id": slot,
                "summary": recipe["title"],
                "description": description(recipe),
            }
            missing = bool(saved and not recipe_id and not existing)
            if saved and not recipe_id and not (retry_missing and missing):
                matching = [
                    item
                    for item in existing
                    if item["attributes"].get("description")
                    == recipe_body["description"]
                ]
                if len(existing) == len(matching) == 1:
                    recipe_id = str(matching[0]["id"])
                else:
                    row["message"] = (
                        saved.get(
                            "detail", "A previous recipe creation is unconfirmed."
                        )
                        + " "
                        + (
                            "No matching title was found in the Skylight cookbook."
                            if not existing
                            else "Several Skylight recipes share this title."
                            if len(existing) > 1
                            else "The title matches but the recipe details differ."
                        )
                        + " Dinner was not scheduled."
                    )
                    continue
            elif saved and recipe_id and recipe_id not in by_id:
                row["message"] = (
                    "The linked recipe is missing from Skylight. "
                    "Review before copying again."
                )
                continue
            elif not saved and len(existing) == 1:
                if (existing[0]["attributes"].get("description") or "") != recipe_body[
                    "description"
                ]:
                    row["message"] = (
                        "A Skylight recipe has this name but different details."
                    )
                    continue
                recipe_id = str(existing[0]["id"])
            elif not saved and (len(existing) > 1):
                row["message"] = (
                    "More than one recipe uses this name. Review the Skylight match."
                )
                continue
            if retry_missing and not missing:
                row.update(status="skipped", message="Outside this recovery request.")
                continue
            if reserved_titles.get(name, key) != key:
                row["message"] = (
                    "More than one recipe uses this name. Review the Skylight match."
                )
                continue
            if prior and (
                prior["date"] != meal["date"]
                or prior["slot"] != slot
                or prior["recipe_id"] != recipe_id
            ):
                row["message"] = (
                    "This published meal changed. Review the old slot in Skylight."
                )
            elif recipe_id and any(rid == recipe_id for rid, _ in occupied[slot_key]):
                row.update(status="scheduled", message="Already scheduled in Skylight.")
            elif prior:
                row["message"] = (
                    prior.get("detail", "A previous meal write could not be confirmed.")
                    + " Check the Dinner slot in Skylight."
                )
            elif occupied[slot_key] or slot_key in claimed:
                row["message"] = (
                    "This Skylight slot already has another meal or is blocked."
                )
            else:
                claimed.add(slot_key)
                reuse = bool(recipe_id or key in recipes)
                reserved_titles[name] = key
                recipes[key] = recipe_body
                if missing:
                    row["previous_attempt"] = saved.get("attempt", "legacy")
                row.update(
                    status="publish",
                    slot=slot,
                    recipe_id=recipe_id,
                    recipe_key=key,
                    recipe_hash=hashlib.sha256(
                        json.dumps(recipe_body, sort_keys=True).encode()
                    ).hexdigest(),
                    message="Reuse the Skylight recipe."
                    if reuse
                    else "Retry copying this missing recipe and schedule Dinner."
                    if missing
                    else "Copy the recipe and schedule it.",
                )
    return rows, recipes
