"""Convert selected recipe lines into reviewable shopping quantities."""

import hashlib
import json
import re
import unicodedata
from datetime import date
from fractions import Fraction
from functools import cache
from importlib.resources import files
from importlib.resources.abc import Traversable
from math import ceil
from typing import Annotated, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    TypeAdapter,
    model_validator,
)

from .shopping import normalize, suggest_staple

Name = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)
]
UNITS = {
    "tsp": ("fl oz", Fraction(1, 6), "tsp teaspoon teaspoons"),
    "tbsp": ("fl oz", Fraction(1, 2), "tbsp tablespoon tablespoons"),
    "cup": ("fl oz", Fraction(8), "cup cups"),
    "pint": ("fl oz", Fraction(16), "pint pints"),
    "quart": ("fl oz", Fraction(32), "quart quarts"),
    "fl oz": ("fl oz", Fraction(1), "fl oz|fluid ounce|fluid ounces"),
    "oz": ("oz", Fraction(1), "oz ounce ounces"),
    "lb": ("oz", Fraction(16), "lb lbs pound pounds"),
    "ml": (
        "fl oz",
        Fraction("1") / Fraction("29.5735295625"),
        "ml milliliter milliliters",
    ),
    "kg": ("oz", Fraction(1000) / Fraction("28.349523125"), "kg kilogram kilograms"),
    "g": ("oz", Fraction("1") / Fraction("28.349523125"), "g gram grams"),
    "clove": ("clove", Fraction(1), "clove cloves"),
    "fillet": ("fillet", Fraction(1), "filet filets fillet fillets"),
    "can": ("can", Fraction(1), "can cans"),
    "jar": ("jar", Fraction(1), "jar jars"),
    "bunch": ("bunch", Fraction(1), "bunch bunches"),
    "each": ("each", Fraction(1), ""),
}
ALIASES = {
    alias: unit
    for unit, (_, _, names) in UNITS.items()
    for alias in (names.split("|") if "|" in names else names.split())
}
UNIT = "|".join(sorted(ALIASES, key=len, reverse=True))
NUMBER = r"(?:\d{1,5} \d{1,4}/\d{1,4}|\d{1,4}/\d{1,4}|\d{1,5}(?:\.\d{1,4})?)"
QUANTITY = rf"(?P<lo>{NUMBER})(?:\s*[-–—]\s*(?P<hi>{NUMBER}))?"
LINE = re.compile(rf"^{QUANTITY}\s+(?:(?P<unit>{UNIT})\b[. ]+)?(?P<name>.+)$")
PACKED = re.compile(
    rf"^(?P<count>{NUMBER})\s*\((?P<size>{NUMBER})"
    rf"(?:\s*[-–—]\s*(?P<upper>{NUMBER}))?\s*(?P<unit>{UNIT})\)"
    r"\s+(?P<container>cans?|jars?|salmon filets?|salmon fillets?)\b\s*(?P<name>.*)$"
)
FRACTIONS = str.maketrans(
    {
        char: " " + unicodedata.normalize("NFKC", char).replace("⁄", "/")
        for char in "¼½¾⅓⅔⅛⅜⅝⅞⅕⅖⅗⅘⅙⅚"
    }
)
PREP = (
    r"chopped|diced|minced|grated|shredded|sliced|cubed|drained|rinsed"
    r"|peeled|halved|crumbled|cut into .+|patted dry|divided"
)


MEAT = re.compile(
    r"\b(?:chicken|turkey|beef|pork|steaks?|lamb|veal|venison|bison|duck|"
    r"sausage[s]?|bacon|ham|prosciutto|pepperoni|salami|brisket|tenderloin[s]?|"
    r"salmon|shrimp|prawns?|tilapia|cod|tuna|halibut|trout|scallops?|"
    r"crab|lobster|fish|mussels?|clams?)\b"
)
NON_MEAT = re.compile(
    r"\b(?:broth|stock|bouillon|base|seasoning|gravy|sauce|flavor(?:ed)?|"
    r"substitute|plant based|vegan|vegetarian)\b"
)


def is_meat(name: str) -> bool:
    name = normalize(name)
    return bool(MEAT.search(name) and not NON_MEAT.search(name))


ConversionUnit = Literal[
    "fl oz",
    "cup",
    "tbsp",
    "tsp",
    "ml",
    "pint",
    "quart",
    "oz",
    "lb",
    "g",
    "kg",
    "each",
    "clove",
    "fillet",
    "bunch",
]
ConversionAmount = Annotated[float, Field(gt=0, le=10000, allow_inf_nan=False)]


class Product(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: Name
    aliases: list[Name] = Field(default_factory=list, max_length=20)
    package: Literal[
        "carton", "can", "jar", "bag", "box", "pack", "bunch", "bottle", "tub", "each"
    ] = "pack"
    size: float | None = Field(default=None, gt=0, le=10000, allow_inf_nan=False)
    unit: Literal[
        "fl oz", "oz", "each", "clove", "cup", "tbsp", "tsp", "ml", "bunch"
    ] = "each"
    source: str = Field(default="", max_length=500)
    conversions: dict[ConversionUnit, ConversionAmount] = Field(default_factory=dict)

    @model_validator(mode="after")
    def unique_conversion_dimensions(self):
        dimensions = {UNITS[unit][0] for unit in self.conversions}
        if len(dimensions) != len(self.conversions):
            raise ValueError(
                "Use one conversion per kind of unit, such as cups or tablespoons"
            )
        if self.size is not None and UNITS[self.unit][0] in dimensions:
            raise ValueError("The package size already covers that conversion unit")
        return self


MAX_PRODUCTS = 200


class ShoppingSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool = True
    combine: bool = True
    suggest_packages: bool = True
    show_sources: bool = True
    hide_staples: bool = False
    catalog_version: Literal[0, 1, 2, 3] = 0
    products: list[Product] = Field(default_factory=list, max_length=MAX_PRODUCTS)

    @model_validator(mode="after")
    def unique_aliases(self):
        seen: dict[str, Product] = {}
        conflicts = []
        for product in self.products:
            names = {normalize(name): name for name in [product.name, *product.aliases]}
            for normalized, name in names.items():
                if previous := seen.get(normalized):
                    conflicts.append(
                        f"“{name}” is used by “{previous.name}” and “{product.name}”"
                    )
                else:
                    seen[normalized] = product
        if conflicts:
            raise ValueError(
                "Each ingredient alias must be unique. " + ". ".join(conflicts)
            )
        return self


class StoreCatalog(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: Name
    products: list[Product] = Field(min_length=1, max_length=MAX_PRODUCTS)

    @model_validator(mode="after")
    def unique_aliases(self):
        ShoppingSettings(products=self.products)
        return self


def catalog_files() -> Traversable:
    return files(__package__).joinpath("store_catalogs")


@cache
def available_store_catalogs() -> dict[str, str]:
    return {
        path.name.removesuffix(".json"): load_store_catalog(
            path.name.removesuffix(".json")
        ).name
        for path in sorted(catalog_files().iterdir(), key=lambda path: path.name)
        if path.name.endswith(".json")
        and path.name not in {"default.json", "legacy-v0.json"}
    }


@cache
def load_store_catalog(store: str | None = None) -> StoreCatalog:
    """Load a named catalog or the repository default."""
    folder = catalog_files()
    if store is None:
        store = json.loads(folder.joinpath("default.json").read_text(encoding="utf-8"))[
            "store"
        ]
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", store) or store in {
        "default",
        "legacy-v0",
    }:
        raise ValueError(f"Invalid store catalog name: {store!r}")
    return StoreCatalog.model_validate_json(
        folder.joinpath(f"{store}.json").read_text(encoding="utf-8")
    )


@cache
def legacy_products() -> tuple[Product, ...]:
    return TypeAdapter(tuple[Product, ...]).validate_json(
        catalog_files().joinpath("legacy-v0.json").read_text(encoding="utf-8")
    )


def upgrade_package_conversions(settings: ShoppingSettings) -> ShoppingSettings:
    defaults = {
        (product.name, product.source, product.package): product
        for product in load_store_catalog("jerrys-foods").products
    }
    products = []
    for product in settings.products:
        default = defaults.get((product.name, product.source, product.package))
        if (
            default is not None
            and default.size == product.size
            and not product.conversions
        ):
            if product.name == "Fresh cilantro" and product.unit in {"bunch", "cup"}:
                product = product.model_copy(
                    update={"unit": default.unit, "conversions": default.conversions}
                )
            elif product.unit == default.unit:
                product = product.model_copy(
                    update={"conversions": default.conversions}
                )
            elif (
                product.name in {"Mayonnaise", "Worcestershire sauce"}
                and product.unit == "oz"
            ):
                product = product.model_copy(update={"unit": default.unit})
        products.append(product)
    return settings.model_copy(update={"catalog_version": 3, "products": products})


def shopping_settings(saved: dict | None = None) -> ShoppingSettings:
    if saved is None:
        return ShoppingSettings(
            catalog_version=3, products=load_store_catalog().products
        )

    settings = ShoppingSettings.model_validate(saved)
    if settings.catalog_version == 3:
        return settings
    if settings.catalog_version in (1, 2):
        return upgrade_package_conversions(settings)

    legacy = {normalize(product.name): product for product in legacy_products()}
    catalog = load_store_catalog("jerrys-foods").products
    updated = {normalize(product.name): product for product in catalog}
    used = {
        normalize(name)
        for product in settings.products
        for name in [product.name, *product.aliases]
    }
    products = []
    for product in settings.products:
        name = normalize(product.name)
        replacement = updated.get(name)
        if product == legacy.get(name) and replacement is not None:
            new_aliases = [
                alias
                for alias in replacement.aliases
                if normalize(alias) not in used
                or normalize(alias) in {normalize(value) for value in product.aliases}
            ]
            product = replacement.model_copy(update={"aliases": new_aliases})
            used.update(normalize(alias) for alias in new_aliases)
        products.append(product)

    for product in catalog:
        if len(products) == MAX_PRODUCTS:
            break
        name = normalize(product.name)
        if name in legacy or name in used:
            continue
        aliases = [alias for alias in product.aliases if normalize(alias) not in used]
        products.append(product.model_copy(update={"aliases": aliases}))
        used.update({name, *(normalize(alias) for alias in aliases)})
    return upgrade_package_conversions(
        settings.model_copy(update={"products": products})
    )


def number(value: str) -> Fraction:
    return sum(map(Fraction, value.split()), Fraction())


def display(value: Fraction) -> str:
    whole, remainder = divmod(value.numerator, value.denominator)
    if not remainder:
        return str(whole)
    if value.denominator <= 16:
        fraction = f"{remainder}/{value.denominator}"
        return f"{whole} {fraction}" if whole else fraction
    return f"{float(value):.4g}"


def clean_name(name: str) -> str:
    name = re.sub(
        rf",\s*(?:(?:finely|roughly|thinly|freshly)\s+)?(?:{PREP})(?:[,. ].*)?$",
        "",
        name,
    )
    if not re.match(r"^(?:diced|crushed|whole) tomatoes\b", name):
        name = re.sub(
            rf"^(?:(?:finely|roughly|thinly|freshly)\s+)?(?:{PREP})\s+", "", name
        )
    return normalize(name.strip(" .,"))


def parse_line(text: str):
    line = unicodedata.normalize("NFKC", text.lower().translate(FRACTIONS))
    line = " ".join(line.replace("⁄", "/").split())
    line = re.sub(
        r"^(\d+(?:\.\d+)?)\s+(ounce|oz)\s+(can|jar)\s+",
        r"1 (\1 \2) \3 ",
        line,
    )
    line = re.sub(
        r"^(\d+)\s*\(\s*(\d+(?:\.\d+)?)[- ]+(ounce|oz)\s*\)", r"\1 (\2 \3)", line
    )
    if re.search(
        r"\b(?:or|optional|plus|about|heaping|to taste|as needed|for serving)\b", line
    ):
        return None
    if packed := PACKED.fullmatch(line):
        count = number(packed["count"])
        size = number(packed["size"])
        high = number(packed["upper"] or packed["size"])
        unit, factor, _ = UNITS[ALIASES[packed["unit"]]]
        if (
            count <= 0
            or count.denominator != 1
            or size <= 0
            or high < size
            or unit not in ("oz", "fl oz")
        ):
            return None
        container = packed["container"]
        if container.startswith("salmon") and unit == "oz":
            return (
                "salmon fillets",
                count,
                count,
                "fillet",
                f"{display(size * factor / 16)}–{display(high * factor / 16)} lb each"
                if size != high
                else f"{display(size * factor / 16)} lb each",
            )
        if not packed["name"] or size != high or "(" in packed["name"]:
            return None
        name = clean_name(
            ("canned " if container.startswith("can") else "") + packed["name"]
        )
        detail_unit, detail_factor = (
            ("lb", 16) if unit == "oz" and is_meat(name) else (unit, 1)
        )
        return (
            name,
            count * size * factor,
            count * size * factor,
            unit,
            f"{display(count)} × {display(size * factor / detail_factor)}"
            f" {detail_unit} {container.rstrip('s')}",
        )
    if "(" in line or ")" in line:
        return None
    if match := LINE.fullmatch(line):
        name = match["name"]
        unit = ALIASES.get(match["unit"], "each")
        if unit == "each" and re.fullmatch(r"garlic cloves?(?:,.*)?", name):
            name, unit = "garlic", "clove"
        if unit == "can" and not name.startswith("canned "):
            name = "canned " + name.removeprefix("of ")
        name = clean_name(name)
        if not name or re.search(r"\d|[,/]", name):
            return None
        low, high = number(match["lo"]), number(match["hi"] or match["lo"])
        if low <= 0 or high < low:
            return None
        base, factor, _ = UNITS[unit]
        return name, low * factor, high * factor, base, ""
    return None


def product_aliases(settings: ShoppingSettings) -> dict[str, Product]:
    return {
        normalize(name): product
        for product in settings.products
        for name in [product.name, *product.aliases]
    }


def parse_ingredient(text: str):
    try:
        return parse_line(text)
    except (ValueError, ZeroDivisionError):
        return None


def ingredient_details(items: list[dict], settings: ShoppingSettings) -> dict:
    aliases = product_aliases(settings)
    details = {}
    for item in items:
        parsed = parse_ingredient(item["text"])
        name = parsed[0] if parsed else suggest_staple(item["text"])
        product = aliases.get(normalize(name))
        details[item["key"]] = {
            "name": name,
            "mapping": product.name if product else None,
        }
        if settings.enabled and parsed and not parsed[4]:
            details[item["key"]]["combine_group"] = [
                product.name if product else name,
                parsed[3],
            ]
    individual = settings.model_copy(update={"combine": False})
    for row in build_plan(items, individual):
        details[row["keys"][0]]["quantity"] = {
            key: row[key]
            for key in (
                "text",
                "needed",
                "review",
                "package_reference",
                "unit_mismatch",
                "explanation",
            )
            if key in row
        }
    return details


def build_plan(
    items: list[dict],
    settings: ShoppingSettings,
    combine_overrides: dict[str, bool] | None = None,
) -> list[dict]:
    overrides = combine_overrides or {}
    aliases = product_aliases(settings)
    groups = {}
    for item in items:
        parsed = parse_ingredient(item["text"]) if settings.enabled else None
        if parsed is None:
            groups[item["key"]] = {
                "text": item["text"],
                "needed": "",
                "review": settings.enabled,
                **(
                    {
                        "explanation": (
                            "This recipe line needs review, so the list uses "
                            "its original wording."
                        )
                    }
                    if settings.enabled
                    else {}
                ),
                "keys": [item["key"]],
                "sources": [item],
            }
            continue
        name, low, high, unit, detail = parsed
        product = aliases.get(name)
        if product:
            name = product.name
        if overrides.get(item["key"], settings.combine) and not detail:
            key = (name, unit)
        else:
            key = item["key"]
        row = groups.setdefault(
            key,
            {
                "name": name,
                "low": Fraction(),
                "high": Fraction(),
                "unit": unit,
                "detail": detail,
                "product": product,
                "keys": [],
                "sources": [],
                "amounts": [],
            },
        )
        row["amounts"].append((low, high))
        row["low"] += low
        row["high"] += high
        row["keys"].append(item["key"])
        row["sources"].append(item)

    result = []
    for row in groups.values():
        if "name" not in row:
            result.append(row)
            continue
        name, unit, low, high = (row[k] for k in ("name", "unit", "low", "high"))
        product = row["product"]
        label_unit, factor = unit, Fraction(1)
        meat = is_meat(name) or (
            product is not None and any(map(is_meat, product.aliases))
        )
        if unit == "oz" and (meat or high >= 16):
            label_unit, factor = "lb", Fraction(16)
        elif unit == "fl oz" and (not product or product.unit != "fl oz"):
            if high >= 4:
                label_unit, factor = "cup", Fraction(8)
            elif high >= Fraction(1, 2):
                label_unit, factor = "tbsp", Fraction(1, 2)
            else:
                label_unit, factor = "tsp", Fraction(1, 6)
        quantity = display(low / factor)
        if high != low:
            quantity += "–" + display(high / factor)
        if label_unit != "each":
            quantity += " " + label_unit
            if (
                label_unit in ("cup", "clove", "fillet", "can", "jar", "bunch")
                and high / factor > 1
            ):
                quantity = (
                    quantity.removesuffix("bunch") + "bunches"
                    if unit == "bunch"
                    else quantity + "s"
                )
        text = f"{name} — {quantity}"
        if row["detail"]:
            text += f" ({row['detail']})"
        package_reference = ""
        unit_mismatch = False
        explanation = ""
        if (
            settings.suggest_packages
            and product
            and product.package != "each"
            and (product.size or product.conversions)
            and not row["detail"]
        ):
            base, size_factor, _ = UNITS[product.unit]
            capacity = None
            if product.size:
                size = Fraction(str(product.size))
                package_size = (
                    f"{display(size * size_factor / 16)} lb"
                    if meat and base == "oz"
                    else f"{product.size:g} {product.unit}"
                )
                capacity_label = package_size
                package_reference = f"Store size: {package_size} per {product.package}"
                if base == unit:
                    capacity = size * size_factor
            if unit == product.package and capacity is None:
                capacity = Fraction(1)
                capacity_label = f"1 {product.package}"
            if capacity is None:
                for measure, amount in product.conversions.items():
                    dimension, factor, _ = UNITS[measure]
                    if dimension == unit:
                        capacity = Fraction(str(amount)) * factor
                        capacity_label = f"{amount:.3g} {measure}"
                        package_reference = (
                            f"Estimated yield: {capacity_label} per {product.package}"
                        )
                        break
            unit_mismatch = capacity is None
            if unit_mismatch:
                explanation = (
                    "The store mapping has no conversion for the recipe unit, "
                    "so the list uses the recipe amount."
                )
            if capacity is not None:
                packs = ceil(high / capacity)
                package = product.package + (
                    ("es" if product.package in ("box", "bunch") else "s")
                    if packs > 1
                    else ""
                )
                shopping_name = re.sub(
                    r"^[A-Z](?=[a-z])", lambda match: match[0].lower(), name
                )
                text = f"{packs} {package} of {shopping_name}"
                needed = f"{display(high / factor)} {label_unit}".rstrip()
                if label_unit == "each":
                    needed = display(high)
                estimate = (
                    " (estimated)" if package_reference.startswith("Estimated") else ""
                )
                explanation = (
                    f"{needed} needed ÷ {capacity_label} per {product.package}"
                    f"{estimate}. Round up to {packs} {package}."
                )
                if high != low:
                    explanation = (
                        "Uses the upper end of the recipe range. " + explanation
                    )
        if not explanation:
            explanation = (
                "Store package counts are off, so the list uses the recipe amount."
                if not settings.suggest_packages
                else "No applicable package count. The list uses the recipe amount."
            )
        if len(row["keys"]) > 1:
            amounts = row["amounts"]
            if len(amounts) <= 4 and all(lower == upper for lower, upper in amounts):
                parts = " + ".join(display(amount / factor) for amount, _ in amounts)
                unit_suffix = "" if label_unit == "each" else f" {label_unit}"
                explanation = f"{parts}{unit_suffix} = {quantity} needed. {explanation}"
            else:
                explanation = (
                    f"Combined {len(row['keys'])} recipe lines for a total of "
                    f"{quantity}. {explanation}"
                )
        result.append(
            {
                **(
                    {"package_reference": package_reference}
                    if package_reference
                    else {}
                ),
                **({"unit_mismatch": True} if unit_mismatch else {}),
                "text": text,
                "needed": quantity,
                "explanation": explanation,
                "review": False,
                "keys": row["keys"],
                "sources": row["sources"],
            }
        )
    return result


def plan_revision(rows: list[dict], issues: list[dict] | None = None) -> str:
    import_rows = [
        {key: value for key, value in row.items() if key != "explanation"}
        for row in rows
    ]
    return hashlib.sha256(
        json.dumps([import_rows, issues or []], sort_keys=True).encode()
    ).hexdigest()


def meal_date_suffix(row: dict) -> str:
    """Format source dates as calendar days without a time-zone conversion."""
    dates = sorted(
        {
            date.fromisoformat(source["date"])
            for source in row["sources"]
            if source.get("date")
        }
    )
    if not dates:
        return ""
    labels = [day.strftime("%A, %b ") + str(day.day) for day in dates]
    if dates[0].year != dates[-1].year:
        labels = [
            f"{label}, {day.year}" for label, day in zip(labels, dates, strict=True)
        ]
    return " (for " + "; ".join(labels) + ")"
