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
Type an ingredient name and select **Add staple**, or select **Add staple** beside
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

Open **Recipe Keeper → Menu ⋮ → Recipe Keeper settings**. The settings apply to
the selected Recipe Keeper account. An HA administrator can save them, including
when Recipe Keeper cloud editing is off.

- Review shopping quantities before adding, or use the original line-by-line import.
- Turn combining, package suggestions, original recipe lines, and the default
  pantry filter on or off independently.
- Expand an ingredient group to edit its name, alternate names and package size.
  Use the name after quantities and preparation words are removed. For example,
  use `scallions` as an alternate name for `green onions`.
- Choose ingredients in the regular checklist, then select **Review shopping
  quantities**. The review shows the destination list, what to buy, and the recipe
  total. Select **Back** to adjust which lines to include before adding them.

The defaults include 89 Jerry’s Foods listings with package sizes or sale units,
plus a grouping for fresh garlic. Use **Find a store size or alias** to search
the catalog. Expand an entry and add recipe names in **Aliases**, one per line.
Aliases use whole ingredient names after quantity parsing and basic prep cleanup.
Case, hyphens, and extra spaces do not affect matching.

Existing accounts receive the expanded defaults alongside their saved products.
Custom package sizes and alias assignments take precedence. The shipped sizes
link to Jerry’s listings and serve as shopping references. When the recipe amount
and store size use different kinds of units, the review shows the package size
as a reference alongside the recipe amount.

Compatible quantities are combined before package counts are rounded up. Weight,
volume and counts stay separate unless the package specifies a compatible amount.
For ranges, package suggestions cover the upper end. Explicit per-piece sizes
and cans with specified sizes stay visible. Conflicting amounts, alternatives and
other unparsed lines keep their original text and are marked for review. To suggest bunches from a measured volume of herbs, enter the expected
amount per bunch in the catalog.

Combined shopping imports track the original recipe lines to avoid duplicate
additions. If only some lines in a combined row were previously imported, uncheck
those lines and review the remainder before importing again. Meal scale and
linked-recipe handling retain the existing preview checks.

In the quantity review, open **⋯** beside an item and check **Include meal date**.
The label updates in the review and carries over to the shopping list, for example
`avocados — 2 (for Thursday, Dec 10)`. Combined rows include all distinct planned
dates for the selected ingredients.
