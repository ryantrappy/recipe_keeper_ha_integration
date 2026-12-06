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
