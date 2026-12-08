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
      "conversions": {"cup": 1.5},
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
- Optional `conversions` maps a recipe unit to the amount supplied by one
  retail package. For example, `{"each": 7, "cup": 3.5}` lets a 16 oz bag of
  carrots match recipe counts, volumes, and weights. Use just one unit per
  kind of measurement. The planner already converts cups, tablespoons and
  fluid ounces to the same volume basis. Use positive numbers and omit
  equivalents you cannot estimate reliably.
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

### Jerry’s yield estimates

The catalog uses label-backed estimates where available and household measures
where preparation varies. The basil conversion is based on chopped leaves,
the Parmesan conversion is based on standard grated Parmesan, and onions use
medium-size counts. Bay leaves and seasoning blends are approximate. Package
counts for chipotles and pepperoncini need a drained yield from the actual
package. Block feta needs a reliable cubed yield. The Cajun seasoning estimate came
from a different blend. Coconut milk retains the retail volume because the
recipe already specifies a can.

The kosher salt conversion uses the exact brand's serving of ¼ tsp per 1.2 g.
The lemon bag uses the lower end of the buying guide's 2–3 lemons per pound.
[Essential Everyday coarse kosher salt](https://www.essentialeveryday.com/products/product.kosher-salt-coarse-041303099360.html)
[UC Extension produce buying guide](https://ucanr.edu/sites/default/files/2024-03/395915.pdf#page=3)
