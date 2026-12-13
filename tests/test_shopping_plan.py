"""Verify retail quantities from representative recipe lines."""

import json
from pathlib import Path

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
    assert row["text"] == "2 cartons of low sodium chicken broth"
    assert row["needed"] == "40 fl oz"
    assert row["keys"] == ["0", "1", "2"]


@pytest.mark.parametrize(
    ("suggest_packages", "expected"),
    [
        (True, "1 carton of chicken broth"),
        (False, "Chicken broth — 16 fl oz"),
    ],
)
def test_broth_uses_store_package_count_by_default(
    suggest_packages: bool, expected: str
) -> None:
    (row,) = plan("2 cups chicken broth", suggest_packages=suggest_packages)
    assert row["text"] == expected
    assert row["needed"] == "16 fl oz"


def test_fresh_preparation_and_unicode_fractions() -> None:
    (row,) = plan("½ cup fresh cilantro, chopped", "1/2 cup chopped cilantro")
    assert row["text"] == "1 bunch of fresh cilantro"
    assert row["needed"] == "1 cup"
    assert row["package_reference"] == "Estimated yield: 1 cup per bunch"
    assert row["explanation"] == (
        "1/2 + 1/2 cup = 1 cup needed. "
        "1 cup needed ÷ 1 cup per bunch (estimated). Round up to 1 bunch."
    )
    assert "unit_mismatch" not in row
    assert row["keys"] == ["0", "1"]


@pytest.mark.parametrize(
    ("line", "expected"),
    [
        ("1/2 cup fresh cilantro, chopped", "1 bunch of fresh cilantro"),
        ("1 1/2 cups fresh cilantro, chopped", "2 bunches of fresh cilantro"),
        ("2 bunches fresh cilantro", "2 bunches of fresh cilantro"),
    ],
)
def test_cilantro_rounds_up_to_whole_bunches(line: str, expected: str) -> None:
    (row,) = plan(line)
    assert row["text"] == expected


def test_upgrade_cilantro_preserves_custom_yields_and_aliases() -> None:
    cilantro = next(
        product.model_dump()
        for product in shopping_settings().products
        if product.name == "Fresh cilantro"
    )
    cilantro["aliases"].append("my cilantro")
    old = {**cilantro, "unit": "cup", "conversions": {}}
    baseline = shopping_settings({"catalog_version": 2, "products": [old]})
    assert baseline.products[0].unit == "bunch"
    assert baseline.products[0].conversions == {"cup": 1}
    assert "my cilantro" in baseline.products[0].aliases
    custom = shopping_settings(
        {"catalog_version": 2, "products": [{**old, "size": 0.75}]}
    )
    assert custom.products[0].size == 0.75
    assert custom.products[0].unit == "cup"
    removed = shopping_settings({"catalog_version": 1, "products": []})
    assert removed.products == []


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
    assert rows[-1]["text"] == "1 can of canned diced tomatoes"


def test_portion_count_and_explicit_package_are_preserved() -> None:
    salmon, coconut = plan(
        "4 (4-6 ounce) salmon filets, cut into bite-size chunks",
        "13.5 ounce can coconut milk",
    )
    assert salmon["text"] == "salmon fillets — 4 fillets (1/4–3/8 lb each)"
    assert coconut["text"] == "canned coconut milk — 13 1/2 oz (1 × 13 1/2 oz can)"


def test_meat_weights_and_store_packages_use_pounds() -> None:
    tenders, beef, pork, broth = plan(
        "8 ounces boneless skinless chicken tenders",
        "3–5 oz ground beef",
        "200 g pork chops",
        "8 oz chicken broth",
    )
    assert tenders["needed"] == "1/2 lb"
    assert tenders["text"] == "1 pack of chicken tenders"
    assert beef["text"] == "ground beef — 3/16–5/16 lb"
    assert pork["text"] == "pork chops — 0.4409 lb"
    assert broth["needed"] == "8 oz"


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
    assert row["text"] == "1 bottle of extra virgin olive oil"
    assert row["needed"] == "9 fl oz"


@pytest.mark.parametrize(
    ("line", "expected", "reference"),
    [
        (
            "1 cup chopped carrots",
            "1 bag of carrots",
            "Estimated yield: 3.5 cup per bag",
        ),
        ("8 carrots", "2 bags of carrots", "Estimated yield: 7 each per bag"),
        ("16 oz carrots", "1 bag of carrots", "Store size: 16 oz per bag"),
        (
            "1 cup fresh baby spinach",
            "1 pack of fresh baby spinach",
            "Estimated yield: 10 cup per pack",
        ),
    ],
)
def test_multiple_units_resolve_the_same_package(
    line: str, expected: str, reference: str
) -> None:
    (row,) = plan(line)
    assert row["text"] == expected
    assert row["package_reference"] == reference
    assert "unit_mismatch" not in row


def test_incompatible_size_still_warns_when_no_conversion_is_defined() -> None:
    (row,) = plan("1 cup whole pepperoncini")
    assert row["unit_mismatch"] is True
    (recipe_only,) = plan("1 cup whole pepperoncini", suggest_packages=False)
    assert "unit_mismatch" not in recipe_only


def test_bundled_store_catalogs_load_by_id() -> None:
    from recipe_assistant.shopping_plan import (
        available_store_catalogs,
        load_store_catalog,
    )

    assert "jerrys-foods" in available_store_catalogs()
    assert load_store_catalog("jerrys-foods").products == shopping_settings().products
    with pytest.raises(ValueError, match="Invalid store catalog name"):
        load_store_catalog("../shopping_plan")


def test_new_store_is_discovered_and_can_become_the_default(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from recipe_assistant import shopping_plan

    (tmp_path / "default.json").write_text('{"store": "example-market"}')
    (tmp_path / "example-market.json").write_text(
        json.dumps(
            {
                "name": "Example Market",
                "products": [
                    {
                        "name": "Rolled oats",
                        "aliases": ["old fashioned oats"],
                        "package": "bag",
                        "size": 12,
                        "unit": "oz",
                    }
                ],
            }
        )
    )
    monkeypatch.setattr(shopping_plan, "catalog_files", lambda: tmp_path)
    monkeypatch.setattr(
        shopping_plan,
        "load_store_catalog",
        shopping_plan.load_store_catalog.__wrapped__,
    )
    assert shopping_plan.available_store_catalogs.__wrapped__() == {
        "example-market": "Example Market"
    }
    (row,) = shopping_plan.build_plan(
        [{"key": "oats", "text": "8 oz old fashioned oats"}], shopping_settings()
    )
    assert row["text"] == "1 bag of rolled oats"


def test_upgrade_preserves_custom_sizes_alias_ownership_and_removed_entries() -> None:
    from recipe_assistant.shopping_plan import legacy_products

    saved = [
        product.model_dump()
        for product in legacy_products()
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
