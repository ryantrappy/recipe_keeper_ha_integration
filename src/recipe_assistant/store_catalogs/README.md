# Store catalogs

Edit the JSON files in this folder to maintain the ingredient aliases, package
sizes and store listing links used by Recipe Keeper's shopping quantities.
[jerrys-foods.json](jerrys-foods.json) contains 90 ingredient groups, including
89 Jerry’s Foods listings.

Each store file has a display `name` and a `products` array. For example:

```json
{
  "name": "Example Market",
  "products": [
    {
      "name": "Canned chickpeas",
      "aliases": ["canned garbanzo beans", "canned chick peas"],
      "package": "can",
      "size": 15.5,
      "unit": "oz",
      "source": "https://example.com/products/chickpeas"
    }
  ]
}
```

- Use lowercase letters, numbers and hyphens in the filename, such as
  `example-market.json`. The filename without `.json` is the store ID.
- An ingredient name or alias can belong to only one group per store. Matching
  ignores capitalization and normalizes whitespace and hyphens.
- `package` accepts `carton`, `can`, `jar`, `bag`, `box`, `pack`, `bunch`,
  `bottle`, `tub` or `each`. `unit` accepts `fl oz`, `oz`, `each`, `clove`,
  `cup`, `tbsp`, `tsp`, `ml` or `bunch`. Use `"size": null` for alias-only
  groups and an empty `source` when there is no listing link.
- [default.json](default.json) chooses the initial catalog for accounts without
  saved shopping settings. [legacy-v0.json](legacy-v0.json) is the historical
  baseline for upgrading accounts from the original starter catalog.

After editing or adding a file, run these commands from the repository root.
The first command updates the HACS bundle. Commit that generated copy together
with your catalog changes when you are ready to release.

```sh
python3 scripts/bundle_client.py
uv run --no-sync pytest tests/test_shopping_plan.py
```

After installing the updated integration, use **Recipe Keeper → ⋮ →
Shopping settings → Store catalog → Load catalog** to load a catalog into the
editor. This replaces the ingredient groups in the draft. Select **Save
settings** to apply it to the account. Existing saved groups remain in use until
you save a replacement. To preserve individual custom groups, copy them into
the chosen catalog or add them back to the draft before saving.
