# Choose which ingredients to buy

Ingredient previews support selecting a subset of lines. A pantry staple is a
default suggestion to skip an ingredient, not a deletion from a recipe or a
permanent ban on purchasing it.

For example, the HACS ingredient checklist can look like this:

- [ ] 2 tablespoons olive oil — always stocked
- [x] 1 can white beans
- [x] 1 lemon

Only selected ingredients belong in the eventual list import. The user can
select olive oil when running low or unselect beans already in the cupboard.
The full recipe and its ingredient quantities remain unchanged.

## Current API support

The selection logic works with either backend. Set pantry staples in `.env`:

```dotenv
RECIPE_ASSISTANT_PANTRY_STAPLES='["olive oil"]'
```

Restart the server after editing this setting. No other staples are assumed.

`GET /v1/shopping-preview?start=YYYY-MM-DD&end=YYYY-MM-DD` returns:

- `items`: every eligible ingredient line, with `selected`, `pantry_match`, and an
  editable `pantry_suggestion` for saving a staple.
- `selected_items`: the subset selected by default, excluding matched staples.
- `ready` and `issues`: existing recipe/scale review status, preserved unchanged.

After choosing lines, submit their stable keys to the same path with POST:

```json
{
  "start": "2026-10-19",
  "end": "2026-10-25",
  "selected_keys": ["<ingredient key from the preview>"]
}
```

The returned `selected_items` contains only those choices. An explicit selection
can include a pantry staple without changing the saved preference. An empty
list selects nothing; omitted/null keys apply the pantry defaults. This POST
only computes a selection; it does not write to a shopping list or cloud data.
If a selected key disappeared because ingredients or planned meals changed, the
API returns 409 and asks for a fresh preview instead of silently importing a
different set. Invalid date ranges return 422.

Pantry matching ignores case and handles common quantities, measures, and
descriptions such as `extra-virgin olive oil`. It deliberately leaves uncertain
or distinct foods selected: `olive oil mayonnaise`, `olive oil cooking spray`,
and `olive oil or butter` are not automatically treated as plain olive oil.
Use full ingredient names in pantry rules. The matcher is conservative, not a
complete natural-language ingredient parser; all lines stay available for review.

This selects whole ingredient lines. Splitting a quantity, such as buying only
half the required flour, needs a separate quantity editing feature.

## HACS pantry controls

In the **Recipe Keeper** sidebar, open **Choose what to buy → Pantry staples**.
Type an ingredient name and select **Add staple**, or choose **⋮ → Add pantry staple** beside
an ingredient line to start with an editable suggestion. Use names such as
`olive oil` or `black pepper`; review the suggestion before saving it. **Remove**
deletes a saved pantry preference. These controls work even without planned meals
and with Recipe Keeper editing disabled, and require an HA administrator.

The native integration persists pantry rules per account in HA options. It uses
the same client selection behavior as the API, independently of `.env`.
Adding a staple unchecks new matching lines without resetting your other choices.
Removing one keeps your current choices; future previews use the updated defaults.

The checklist shows pantry matches, permits per-shop overrides, submits only
explicit selected keys, retains stale-data/unresolved-recipe warnings, and keeps
durable import receipts for duplicate protection and uncertain outcomes.
Automations can use `recipe_keeper.add_pantry_staple` and
`recipe_keeper.remove_pantry_staple` with `config_entry_id` and `ingredient`.

A pantry preference does not change recipes, delete an item already on the
shopping list, or mark it purchased.

## Shopping quantities and Jerry’s Foods presets

Use **Show shopping quantities** above the ingredient checklist to see what each
recipe’s own quantity. **Total for all recipes** shows the selected total
for each group. Adding the selection combines compatible lines before rounding
to packages. The ⓘ button explains missing supermarket sizes. Use **⋮ → Group with like
ingredients** to combine or split all selected lines for that ingredient with
compatible units. This overrides the account default for the current meal-plan
range. Use **Sort by** to switch between the original recipe order and ingredient
name (A–Z). Choose **Add to shopping list**
after checking the amounts. The add button stays above the ingredient list.
When a store mapping has a compatible package size, the list uses the package
count by default. For example, 2 cups of chicken broth becomes
`1 Carton of chicken broth`. The first letter is capitalized on import.
Check the status below the add button for skipped or unconfirmed items. Turn off **Use store package counts when adding** in
**Shopping settings** to use the recipe amount.

Expand **Why this amount?** to see the recipe total, the package capacity or
estimated yield, and how the preview rounds up. If a conversion is missing,
the explanation shows why the list uses the recipe amount.

Open **Recipe Keeper → ⋮ → Shopping settings** to control combining, package
suggestions, the default pantry filter, and whether imports use formatted
quantities or original recipe lines. The display toggle only changes what is
visible in the checklist.

From an ingredient's **⋮** menu, choose **View store mapping** to open its group
or **Create store mapping** to start a group with the ingredient name filled in.
An HA administrator can save names, aliases and package sizes even when cloud
editing is off. The group list starts in A–Z order and can be sorted Z–A. For
example, use `scallions` as an alias for `green onions`.

The [store catalog folder](../src/recipe_assistant/store_catalogs/) contains the
JSON source for these mappings. To load an updated catalog or switch stores,
choose **Store catalog → Load catalog** in **Shopping settings**, then save the
draft when it contains the groups you want.

The defaults include 89 Jerry’s Foods listings with package sizes or sale units,
plus a grouping for fresh garlic. Use **Find a store size or alias** to search
the catalog. Expand an entry and add recipe names in **Aliases**, one per line.
Aliases use whole ingredient names after quantity parsing and basic prep cleanup.
Case, hyphens, and extra spaces do not affect matching.

Existing accounts receive the expanded defaults alongside their saved products.
Custom package sizes and alias assignments take precedence. The shipped sizes
link to Jerry’s listings and serve as shopping references. When the recipe amount
and store size use different kinds of units, the review shows the package size
as a reference alongside the recipe amount. A warning icon beside the ingredient
explains when the shopping list falls back to the recipe amount.

Compatible quantities are combined before package counts are rounded up. Weight,
volume and counts stay separate unless the package specifies a compatible amount.
Meat and seafood weights appear in pounds, including package sizes. For ranges,
package suggestions cover the upper end. Explicit per-piece sizes
and cans with specified sizes stay visible. Conflicting amounts, alternatives and
other unparsed lines keep their original text and show an information icon. To estimate a package from another unit, enter its recipe amount in
**Recipe amounts per package**, such as `1 cup` per bunch or `7 each` per bag. Fresh cilantro defaults to an estimated one
cup of chopped cilantro per bunch. Actual yield varies by bunch size.
[Utah State University Extension produce conversions](https://extension.usu.edu/fscreate/files/2023-25-staff/Farmers-Market-Toolkit.pdf#page=18)

Combined shopping imports track the original recipe lines to avoid duplicate
additions. If only some lines in a combined row were previously imported, uncheck
those lines and review the remainder before importing again. Meal scale and
linked-recipe handling retain the existing preview checks.

In the ingredient checklist, choose **⋮ → Include meal date for entry** for the ingredients
you want dated. The date appears in the inline quantities and on the shopping list,
for example `Avocados — 2 (for Thursday, Dec 10)`. When quantities combine,
enabling the date option on any selected source includes all meal dates for that
combined item. The date option also works when
formatted quantities are disabled.
