"""Verify retail quantities from representative recipe lines."""

import pytest

from recipe_assistant.shopping_plan import build_plan, plan_revision, shopping_settings


def plan(*texts: str, **overrides) -> list[dict]:
    settings = shopping_settings()
    settings = shopping_settings({**settings.model_dump(), **overrides})
    return build_plan(
        [{"key": str(i), "text": text} for i, text in enumerate(texts)], settings
    )


def test_grouped_broth_rounds_up_only_the_buy_quantity() -> None:
    (row,) = plan(
        "2 cups low-sodium chicken broth",
        "1 pint reduced sodium chicken broth",
        "1 cup low sodium chicken broth",
    )
    assert row["text"] == "Low sodium chicken broth — buy 2 cartons (32 fl oz each)"
    assert row["needed"] == "40 fl oz"
    assert row["keys"] == ["0", "1", "2"]


def test_fresh_preparation_and_unicode_fractions() -> None:
    (row,) = plan("½ cup fresh cilantro, chopped", "1/2 cup chopped cilantro")
    assert row["text"] == "Fresh cilantro — 1 cup"
    assert row["keys"] == ["0", "1"]


def test_separate_food_forms_and_dimensions() -> None:
    rows = plan(
        "1 cup chicken broth",
        "8 oz chicken broth",
        "2 cloves garlic",
        "1 tsp garlic powder",
        "1 cup cherry tomatoes",
        "1 can diced tomatoes",
    )
    assert len(rows) == 6
    assert rows[1]["text"] == "Chicken broth — 8 oz"
    assert rows[-1]["text"] == "Canned diced tomatoes — buy 1 can (14.5 oz)"


def test_portion_count_and_explicit_package_are_preserved() -> None:
    salmon, coconut = plan(
        "4 (4-6 ounce) salmon filets, cut into bite-size chunks",
        "13.5 ounce can coconut milk",
    )
    assert salmon["text"] == "salmon fillets — 4 fillets (4–6 oz each)"
    assert coconut["text"] == "canned coconut milk — 13 1/2 oz (1 × 13 1/2 oz can)"


@pytest.mark.parametrize(
    "line",
    [
        "12 oz dry ditalini rigati pasta (450g or 6 cups cooked)",
        "1 white or yellow onion",
        "1/0 cup milk",
        "salt to taste",
        "1 cup cream (or whole milk)",
    ],
)
def test_review_preserves_unresolved_lines(line: str) -> None:
    (row,) = plan(line)
    assert row["review"] is True
    assert row["text"] == line


def test_options_change_review_fingerprint() -> None:
    lines = ("2 cups chicken broth", "1 cup chicken broth")
    assert len(plan(*lines, combine=False)) == 2
    assert plan(*lines, suggest_packages=False)[0]["text"] == "Chicken broth — 24 fl oz"
    assert plan_revision(plan(*lines)) != plan_revision(
        plan(*lines, suggest_packages=False)
    )


def test_catalog_aliases_combine_and_use_the_listed_bottle_size() -> None:
    (row,) = plan("1 cup extra-virgin olive oil", "2 tbsp EVOO")
    assert row["keys"] == ["0", "1"]
    assert row["text"] == "Extra virgin olive oil — buy 1 bottle (17 fl oz)"
    assert row["needed"] == "9 fl oz"


def test_incompatible_size_is_a_reference_without_a_purchase_count() -> None:
    (row,) = plan("1 cup fresh baby spinach")
    assert row["text"] == "Fresh baby spinach — 1 cup"
    assert row["package_reference"] == "Store size: 10 oz per pack"


def test_upgrade_preserves_custom_sizes_alias_ownership_and_removed_entries() -> None:
    from recipe_assistant.shopping_plan import LEGACY_PRODUCTS

    saved = [
        product.model_dump()
        for product in LEGACY_PRODUCTS
        if product.name != "Cherry tomatoes"
    ]
    saved[0]["size"] = 48
    custom = {
        "name": "My baking flour",
        "aliases": ["ap flour"],
        "size": 64,
        "unit": "oz",
    }
    settings = shopping_settings({"enabled": False, "products": [*saved, custom]})
    products = {product.name: product for product in settings.products}
    assert settings.enabled is False
    assert products["Low sodium chicken broth"].size == 48
    assert products["Garlic powder"].size == 3
    assert products["My baking flour"].aliases == ["ap flour"]
    assert "ap flour" not in products["All-purpose flour"].aliases
    assert "Cherry tomatoes" not in products
    assert products["Balsamic vinegar"].size == 16

    edited = settings.model_dump()
    edited["products"] = [
        p for p in edited["products"] if p["name"] != "Balsamic vinegar"
    ]
    assert shopping_settings(edited).model_dump() == edited
