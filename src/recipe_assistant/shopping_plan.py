"""Convert selected recipe lines into reviewable shopping quantities."""

import hashlib
import json
import re
import unicodedata
from datetime import date
from fractions import Fraction
from math import ceil
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from .jerrys_catalog import CATALOG
from .shopping import normalize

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


MAX_PRODUCTS = 200


class ShoppingSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool = True
    combine: bool = True
    suggest_packages: bool = True
    show_sources: bool = True
    hide_staples: bool = False
    catalog_version: Literal[0, 1] = 0
    products: list[Product] = Field(default_factory=list, max_length=MAX_PRODUCTS)

    @model_validator(mode="after")
    def unique_aliases(self):
        seen = set()
        for product in self.products:
            names = {normalize(name) for name in [product.name, *product.aliases]}
            if "" in names or seen & names:
                raise ValueError(
                    "Each ingredient alias must belong to only one product"
                )
            seen.update(names)
        return self


LEGACY_PRODUCTS = (
    Product(
        name="Low sodium chicken broth",
        aliases=["reduced sodium chicken broth"],
        package="carton",
        size=32,
        unit="fl oz",
        source="https://www.jerrysfoods.com/store/jerrys-food/products/19004607-swanson-organic-low-sodium-chicken-broth-32-oz",
    ),
    Product(
        name="Chicken broth",
        package="carton",
        size=32,
        unit="fl oz",
        source="https://www.jerrysfoods.com/store/jerrys-food/products/16563053-essential-everyday-broth-fat-free-chicken-32-oz",
    ),
    Product(
        name="Canned chickpeas",
        aliases=["canned garbanzo beans", "canned chick peas"],
        package="can",
        size=15.5,
        unit="oz",
        source="https://www.jerrysfoods.com/store/jerrys-food/products/3040895-s-w-garbanzos-chick-peas-15-5-oz",
    ),
    Product(
        name="Canned diced tomatoes",
        aliases=[],
        package="can",
        size=14.5,
        unit="oz",
        source="https://www.jerrysfoods.com/store/jerrys-food/products/89139-essential-everyday-tomatoes-diced-14-5-oz",
    ),
    Product(
        name="Dry orzo",
        aliases=["orzo", "orzo pasta", "dry orzo pasta"],
        package="box",
        size=16,
        unit="oz",
        source="https://www.jerrysfoods.com/store/jerrys-food/products/39271-barilla-classic-blue-box-soup-pasta-orzo-16-oz",
    ),
    Product(
        name="Full-fat canned coconut milk",
        aliases=["canned full-fat coconut milk", "canned full fat coconut milk"],
        package="can",
        size=13.5,
        unit="fl oz",
        source="https://www.jerrysfoods.com/store/jerrys-food/products/49240-native-forest-coconut-milk-organic-unsweetened-classic-13-5-oz",
    ),
    Product(name="Fresh cilantro", aliases=["cilantro"]),
    Product(name="Cherry tomatoes"),
    Product(name="Yellow onion", aliases=["yellow onions"]),
    Product(name="Green onions", aliases=["green onion", "scallions", "scallion"]),
    Product(name="Garlic", aliases=["fresh garlic"]),
    Product(name="Garlic powder"),
)


JERRYS_PRODUCTS = (
    *(
        product
        for product in LEGACY_PRODUCTS
        if product.name
        not in {
            "Garlic powder",
            "Fresh cilantro",
            "Cherry tomatoes",
            "Yellow onion",
            "Green onions",
        }
    ),
    *(
        Product(
            name=name,
            aliases=list(aliases),
            package=package,
            size=size,
            unit=unit,
            source=f"https://www.jerrysfoods.com/store/jerrys-food/products/{slug}",
        )
        for name, aliases, package, size, unit, slug in CATALOG
    ),
)


def shopping_settings(saved: dict | None = None) -> ShoppingSettings:
    if saved is None:
        return ShoppingSettings(catalog_version=1, products=list(JERRYS_PRODUCTS))

    settings = ShoppingSettings.model_validate(saved)
    if settings.catalog_version == 1:
        return settings

    legacy = {normalize(product.name): product for product in LEGACY_PRODUCTS}
    updated = {normalize(product.name): product for product in JERRYS_PRODUCTS}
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

    for product in JERRYS_PRODUCTS:
        if len(products) == MAX_PRODUCTS:
            break
        name = normalize(product.name)
        if name in legacy or name in used:
            continue
        aliases = [alias for alias in product.aliases if normalize(alias) not in used]
        products.append(product.model_copy(update={"aliases": aliases}))
        used.update({name, *(normalize(alias) for alias in aliases)})
    return ShoppingSettings.model_validate(
        {
            **settings.model_dump(),
            "catalog_version": 1,
            "products": products,
        }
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
                f"{display(size * factor)}–{display(high * factor)} oz each"
                if size != high
                else f"{display(size * factor)} oz each",
            )
        if not packed["name"] or size != high or "(" in packed["name"]:
            return None
        return (
            clean_name(
                ("canned " if container.startswith("can") else "") + packed["name"]
            ),
            count * size * factor,
            count * size * factor,
            unit,
            f"{display(count)} × {display(size * factor)}"
            f" {unit} {container.rstrip('s')}",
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


def build_plan(items: list[dict], settings: ShoppingSettings) -> list[dict]:
    aliases = {
        normalize(name): product
        for product in settings.products
        for name in [product.name, *product.aliases]
    }
    groups = {}
    for item in items:
        if not settings.enabled:
            parsed = None
        else:
            try:
                parsed = parse_line(item["text"])
            except (ValueError, ZeroDivisionError):
                parsed = None
        if parsed is None:
            groups[item["key"]] = {
                "text": item["text"],
                "needed": "",
                "review": settings.enabled,
                "keys": [item["key"]],
                "sources": [item],
            }
            continue
        name, low, high, unit, detail = parsed
        product = aliases.get(name)
        if product:
            name = product.name
        if settings.combine and not detail:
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
            },
        )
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
        if unit == "oz" and high >= 16:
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
        if settings.suggest_packages and product and product.size and not row["detail"]:
            base, size_factor, _ = UNITS[product.unit]
            if product.package != "each" and (base == unit or product.package == unit):
                packs = (
                    ceil(high / (Fraction(str(product.size)) * size_factor))
                    if base == unit
                    else ceil(high)
                )
                package = product.package + (
                    ("es" if product.package in ("box", "bunch") else "s")
                    if packs > 1
                    else ""
                )
                text = (
                    f"{name} — buy {packs} {package} "
                    f"({product.size:g} {product.unit}{' each' if packs > 1 else ''})"
                )
            elif product.package != "each" and unit != product.unit:
                package_reference = (
                    f"Store size: {product.size:g} {product.unit} per {product.package}"
                )
        result.append(
            {
                **(
                    {"package_reference": package_reference}
                    if package_reference
                    else {}
                ),
                "text": text,
                "needed": quantity,
                "review": False,
                "keys": row["keys"],
                "sources": row["sources"],
            }
        )
    return result


def plan_revision(rows: list[dict], issues: list[dict] | None = None) -> str:
    return hashlib.sha256(
        json.dumps([rows, issues or []], sort_keys=True).encode()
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
