/* Behavior checks for async editor guards; browser smoke testing covers rendering. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

class Element {
  constructor() { this.children = []; this.dataset = {}; this.value = ''; this.style = {}; this.classList = { toggle() {} }; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  setAttribute(name, value) { this[name] = value; }
  focus() { this.focused = true; }
  select() { this.selectedText = true; }
}
function fixture() {
  let Panel;
  const storage = new Map();
  const context = vm.createContext({
    HTMLElement: class {
      set editContext(_) { throw new Error('Native HTMLElement.editContext requires EditContext'); }
      attachShadow() { this.shadowRoot = {}; }
    },
    document: { createElement: () => new Element() },
    customElements: { get: () => null, define: (_, value) => { Panel = value; } },
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000001' },
    window: { confirm: () => true },
    Intl, Date, console,
  });
  vm.runInContext(fs.readFileSync('custom_components/recipe_keeper/frontend/recipe-keeper-panel.js', 'utf8'), context);
  const panel = new Panel();
  const controls = new Map();
  panel.$ = selector => { if (!controls.has(selector)) controls.set(selector, new Element()); return controls.get(selector); };
  panel.$('#account').value = 'account';
  panel.$('#start').value = '2026-10-20';
  panel.accounts = [{ config_entry_id: 'account', allow_edits: true }];
  panel._hass = { user: { is_admin: true } };
  panel.renderSavedEdits = () => {};
  panel.shadowRoot.querySelectorAll = () => panel.$('#edit-fields').children.map(label => label.children[0]);
  return { panel, storage };
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

 test('new recipe editor avoids native editContext property', async () => {
  const { panel } = fixture();
  await panel.edit('recipe');
  assert.equal(panel.$('#edit').open, true);
  assert.equal(panel.$('#edit-fields').children.length, 6);
});

test('slower editor response cannot replace a newer form or typed text', async () => {
  const { panel } = fixture();
  const first = deferred(), second = deferred();
  panel.action = (_, data) => data.entity_id === 'a' ? first.promise : second.promise;
  const old = panel.edit('recipe', 'a');
  const current = panel.edit('recipe', 'b');
  second.resolve({ fields: { title: 'Recipe B' }, revision: 'b'.repeat(64) });
  await current;
  panel.$('#edit-fields').children[0].children[0].value = 'Unsaved title';
  first.resolve({ fields: { title: 'Recipe A' }, revision: 'a'.repeat(64) });
  await old;
  assert.equal(panel.editSession.id, 'b');
  assert.equal(panel.$('#edit-fields').children[0].children[0].value, 'Unsaved title');
});

test('definitive validation rejection clears UUID and permits correction', async () => {
  const { panel, storage } = fixture();
  await panel.edit('recipe');
  panel.$('#edit-fields').children[0].children[0].value = '   ';
  panel.action = async () => { throw { code: 'service_validation_error', message: 'Invalid title' }; };
  await panel.save();
  assert.equal(panel.$('#save').disabled, false);
  assert.equal(panel.$('#delete').disabled, false);
  assert.equal(panel.pendingEdit, null);
  assert.equal(storage.get('recipe_keeper_pending_edits'), '[]');
});

test('unknown upload response retains UUID and disables further mutations', async () => {
  const { panel, storage } = fixture();
  await panel.edit('recipe');
  panel.$('#edit-fields').children[0].children[0].value = 'Soup';
  panel.action = async () => { throw { code: 'home_assistant_error', message: 'Connection lost' }; };
  await panel.save();
  assert.equal(panel.$('#save').disabled, true);
  assert.equal(panel.$('#delete').disabled, true);
  assert.ok(panel.pendingEdit.operation_id);
  assert.equal(JSON.parse(storage.get('recipe_keeper_pending_edits')).length, 1);
});

test('ingredient shortcut suggests an editable staple without changing selection', () => {
  const { panel } = fixture();
  panel.items = [{ key: 'oil', text: '2 tbsp olive oil', pantry_suggestion: 'olive oil', recipe_title: 'Soup' }];
  panel.selected = new Set(['oil']);
  panel.renderIngredients();
  const row = panel.$('#ingredients').children[0];
  assert.equal(row.children[0].children[0].checked, true);
  const [trigger, menu] = row.children[1].children;
  assert.equal(trigger['aria-label'], 'Options for 2 tbsp olive oil');
  assert.equal(menu.children[0].textContent, 'Add pantry staple');
  menu.children[0].onclick();
  assert.equal(panel.$('#pantry').open, true);
  assert.equal(panel.$('#staple-name').value, 'olive oil');
  assert.equal(panel.$('#staple-name').focused, true);
  assert.deepEqual([...panel.selected], ['oil']);
});

test('saving a staple preserves other choices, shopping list and review acknowledgement', async () => {
  const { panel } = fixture();
  panel.$('#end').value = '2026-10-26';
  panel.previewContext = JSON.stringify(['account', panel.dates()]);
  panel.issueReview = JSON.stringify([]);
  panel.items = [
    { key: 'oil', text: '2 tbsp olive oil', recipe_title: 'Soup', selected: true },
    { key: 'carrot', text: '2 carrots', recipe_title: 'Soup', selected: true },
    { key: 'salt', text: 'salt', recipe_title: 'Soup', selected: false },
  ];
  panel.selected = new Set(['oil', 'carrot']);
  panel.$('#staple-name').value = 'olive oil';
  panel.$('#todo').value = 'todo.other';
  panel.$('#acknowledge').checked = true;
  panel._hass.states = { 'todo.other': { attributes: {} } };
  panel.accounts[0].allow_edits = false;
  panel.action = async (service, data) => {
    if (service === 'add_pantry_staple') {
      assert.equal(data.config_entry_id, 'account');
      assert.equal(data.ingredient, 'olive oil');
      return { pantry_staples: ['olive oil'] };
    }
    if (service === 'get_meal_plan') return { items: [] };
    if (service === 'preview_ingredients') return {
      items: panel.items.map(item => ({ ...item, selected: item.key !== 'oil', pantry_match: item.key === 'oil' ? 'olive oil' : null })),
      issues: [], stale: false,
    };
    throw new Error(`Unexpected action ${service}`);
  };
  await panel.savePantry();
  assert.deepEqual([...panel.selected], ['carrot']);
  assert.deepEqual([...panel.accounts[0].pantry_staples], ['olive oil']);
  assert.equal(panel.$('#staple-name').value, '');
  assert.equal(panel.$('#todo').value, 'todo.other');
  assert.equal(panel.$('#acknowledge').checked, true);
  assert.equal(panel.$('#import').disabled, false);
  assert.equal(panel.pantryBusy, false);
});

test('saving for a previous account cannot overwrite the newly selected account', async () => {
  const { panel } = fixture();
  const response = deferred();
  panel.accounts.push({ config_entry_id: 'other', pantry_staples: ['salt'] });
  panel.action = () => response.promise;
  const save = panel.savePantry(false, 'olive oil');
  panel.$('#account').value = 'other';
  response.resolve({ pantry_staples: ['olive oil'] });
  await save;
  assert.deepEqual([...panel.accounts[1].pantry_staples], ['salt']);
  assert.equal(panel.$('#staples').children[0].children[0].textContent, 'salt');
});

test('pantry failures retain the draft and saved preferences', async () => {
  const { panel } = fixture();
  panel.accounts[0].pantry_staples = ['salt'];
  panel.$('#staple-name').value = 'olive oil';
  panel.action = async () => { throw new Error('Offline'); };
  await assert.rejects(panel.savePantry(), /Offline/);
  assert.equal(panel.$('#staple-name').value, 'olive oil');
  assert.deepEqual([...panel.accounts[0].pantry_staples], ['salt']);
  assert.equal(panel.pantryBusy, false);
  assert.equal(panel.$('#import').disabled, true);
});

test('non-admins can view staples but cannot change them', async () => {
  const { panel } = fixture();
  panel._hass.user.is_admin = false;
  panel.accounts[0].pantry_staples = ['salt'];
  panel.renderPantry();
  assert.equal(panel.$('#pantry-form').hidden, true);
  assert.equal(panel.$('#staples').children[0].children.length, 1);
  panel.action = async () => { throw new Error('Must not call backend'); };
  await panel.savePantry(false, 'olive oil');
});

for (const [title, reason, acknowledged] of [
  ['Original meal', 'unmatched recipe title', true],
  ['Renamed meal', 'unmatched recipe title', false],
  ['Original meal', 'ambiguous recipe title', false],
]) {
  test(`pantry refresh retains issue acknowledgement only for the same review: ${title}, ${reason}`, async () => {
    const { panel } = fixture();
    panel.$('#end').value = '2026-10-26';
    panel.previewContext = JSON.stringify(['account', panel.dates()]);
    panel.issueReview = JSON.stringify([{ meal_id: 'm1', reason: 'unmatched recipe title', title: 'Original meal' }]);
    panel.$('#acknowledge').checked = true;
    panel._hass.states = {};
    panel.action = async service => service === 'get_meal_plan'
      ? { items: [{ id: 'm1', title, date: '2026-10-20', meal_type: 'Dinner' }] }
      : { items: [], issues: [{ meal_id: 'm1', reason }], stale: false };
    await panel.loadWeek(false, true);
    assert.equal(panel.$('#acknowledge').checked, acknowledged);
  });
}

test('hide pantry staples filters rows and restores prior choices when cleared', () => {
  const { panel } = fixture();
  panel.items = [{key:'oil', text:'olive oil', pantry_match:'olive oil'}, {key:'carrot', text:'carrots'}];
  panel.selected = new Set(['oil', 'carrot']);
  panel.$('#hide-staples').checked = true;
  panel.renderIngredients();
  assert.equal(panel.$('#ingredients').children.length, 1);
  assert.deepEqual([...panel.selectedIngredientKeys()], ['carrot']);
  assert.match(panel.$('#selection-count').textContent, /1 pantry staples hidden/);
  panel.$('#hide-staples').checked = false;
  panel.renderIngredients();
  assert.equal(panel.$('#ingredients').children.length, 2);
  assert.deepEqual([...panel.selectedIngredientKeys()], ['oil', 'carrot']);
});

test('filtered-out staples are excluded from shopping imports even if previously selected', async () => {
  const { panel } = fixture();
  panel.items = [{key:'oil', text:'olive oil', pantry_match:'olive oil'}, {key:'carrot', text:'carrots'}];
  panel.selected = new Set(['oil', 'carrot']);
  panel.$('#hide-staples').checked = true;
  panel.previewContext = JSON.stringify(['account', panel.dates()]);
  panel.$('#todo').value = 'todo.groceries';
  let keys;
  panel.action = async (name, data) => {
    assert.equal(name, 'import_ingredients'); keys = [...data.selected_keys];
    return {added_keys: keys, skipped_keys: [], not_attempted_keys: [], uncertain_keys: []};
  };
  await panel.importIngredients();
  assert.deepEqual(keys, ['carrot']);
});

test('all-staples preview shows how to restore hidden ingredients', () => {
  const { panel } = fixture();
  panel.items = [{key:'oil', text:'olive oil', pantry_match:'olive oil'}];
  panel.$('#hide-staples').checked = true;
  panel.renderIngredients();
  assert.match(panel.$('#ingredients').children[0].textContent, /Uncheck Hide pantry staples/);
});

test('shopping list choice is saved to the selected HA account without cloud edits', async () => {
  const { panel } = fixture();
  panel.accounts[0].allow_edits = false;
  panel.accounts[0].todo_entity = 'todo.old';
  panel.$('#todo').value = 'todo.groceries';
  panel.action = async (action, data) => {
    assert.equal(action, 'set_default_shopping_list');
    assert.equal(data.config_entry_id, 'account');
    assert.equal(data.todo_entity, 'todo.groceries');
    return { todo_entity: data.todo_entity };
  };
  await panel.saveShoppingList();
  assert.equal(panel.accounts[0].todo_entity, 'todo.groceries');
  assert.equal(panel.$('#todo').disabled, false);
});

test('inline quantities show the selected plan and add it only on request', async () => {
  const { panel } = fixture();
  panel.items = [{key:'oil', pantry_match:'olive oil'}, {key:'broth', text:'1 carton chicken broth', date:'2026-12-10'}, {key:'other', text:'1 cup chicken broth', date:'2026-12-11'}];
  panel.selected = new Set(['oil', 'broth', 'other']);
  panel.shoppingSettings = {enabled: true};
  panel.$('#show-quantities').checked = true;
  panel.shoppingDetails = {broth: {name:'chicken broth', mapping:'Chicken broth', quantity:{text:'1 carton of chicken broth'}, combine_group:['Chicken broth','fl oz']}};
  panel.$('#hide-staples').checked = true;
  panel.$('#todo').value = 'todo.groceries';
  panel.previewContext = JSON.stringify(['account', panel.dates()]);
  const calls = [];
  panel.action = async (name, data) => {
    calls.push(name);
    assert.deepEqual([...data.selected_keys], ['broth', 'other']);
    if (name === 'preview_shopping_quantities') return {
      revision:'reviewed', show_sources:false,
      rows:[{text:'1 carton of chicken broth', needed:'24 fl oz', explanation:'24 fl oz needed ÷ 32 fl oz per carton. Round up to 1 carton.', keys:['broth', 'other'], sources:[
        {key:'broth', date:'2026-12-10'}, {key:'other', date:'2026-12-11'},
      ]}],
    };
    assert.equal(data.plan_revision, 'reviewed');
    assert.deepEqual([...data.dated_ingredient_keys], ['broth', 'other']);
    return {added_keys:['broth', 'other'], skipped_keys:[], uncertain_keys:[], not_attempted_keys:[]};
  };
  panel.renderIngredients();
  const row = panel.$('#ingredients').children[0];
  const menu = row.children[1].children[1];
  assert.deepEqual(menu.children.map(button => button.textContent), [
    'Group with like ingredients', 'Include meal date for entry',
    'Add pantry staple', 'View store mapping',
  ]);
  const dateOption = menu.children[1];
  assert.equal(dateOption['aria-checked'], 'false');
  dateOption.onclick();
  assert.equal(dateOption['aria-checked'], 'true');
  dateOption.onclick();
  assert.equal(dateOption['aria-checked'], 'false');
  dateOption.onclick();
  assert.equal(menu.children.at(-1).textContent, 'View store mapping');
  await panel.refreshIngredientQuantities();
  assert.deepEqual(calls, ['preview_shopping_quantities']);
  const quantity = panel.quantityLines.get(panel.items[1]);
  const why = panel.quantityExplanations.get(panel.items[1]);
  assert.equal(why.hidden, false);
  assert.equal(why.children[0].textContent, 'Why this amount?');
  assert.match(why.children[1].textContent, /32 fl oz per carton/);
  assert.equal(quantity.textContent, '1 carton of chicken broth (for Thursday, Dec 10)\nTotal for all recipes: 24 fl oz');
  assert.equal(panel.quantityLines.get(panel.items[2]).textContent, '1 cup chicken broth\nTotal for all recipes: 24 fl oz');

  panel.$('#show-quantities').checked = false;
  await panel.refreshIngredientQuantities();
  assert.equal(quantity.hidden, true);
  assert.equal(why.hidden, true);
  await panel.addToShoppingList();
  assert.deepEqual(calls, ['preview_shopping_quantities', 'import_ingredients']);
});


test('a pending inline plan cannot import after the selection changes', async () => {
  const { panel } = fixture();
  panel.items = [{key:'a', text:'1 avocado'}, {key:'b', text:'1 lemon'}];
  panel.selected = new Set(['a']);
  panel.shoppingSettings = {enabled:true};
  panel.previewContext = JSON.stringify(['account', panel.dates()]);
  panel.$('#todo').value = 'todo.groceries';
  const response = deferred();
  const calls = [];
  panel.action = name => { calls.push(name); return response.promise; };

  const add = panel.addToShoppingList();
  panel.selected = new Set(['b']);
  response.resolve({revision:'outdated', rows:[]});
  await add;
  assert.deepEqual(calls, ['preview_shopping_quantities']);
  assert.equal(panel.$('#import').disabled, false);
});

test('unmapped ingredients offer to create a store mapping', () => {
  const { panel } = fixture();
  panel.items = [{key:'carrot', text:'2 carrots'}];
  panel.shoppingDetails = {carrot: {name:'carrots', mapping:null}};
  let opened;
  panel.openShoppingSettings = async ingredient => { opened = ingredient; };
  panel.renderIngredients();
  const menu = panel.$('#ingredients').children[0].children[1].children[1];
  const create = menu.children.at(-1);
  assert.equal(create.textContent, 'Create store mapping');
  create.onclick();
  assert.deepEqual(opened, {name:'carrots', mapping:null});
});


test('incompatible store units show a warning with an expandable explanation', () => {
  const { panel } = fixture();
  panel.items = [{key:'spinach', text:'1 cup fresh baby spinach'}, {key:'cilantro', text:'1 cup cilantro'}];
  panel.shoppingDetails = {
    spinach: {name:'spinach', quantity:{unit_mismatch:true}},
    cilantro: {name:'cilantro', quantity:{text:'1 bunch of fresh cilantro'}},
  };
  panel.renderIngredients();
  const [spinach, cilantro] = panel.$('#ingredients').children;
  const [label, warning] = spinach.children;
  const note = label.children[1].children.at(-1);
  assert.equal(warning.className, 'unit-warning');
  assert.match(warning['aria-label'], /uses the recipe amount/);
  assert.equal(note.hidden, true);
  warning.onclick();
  assert.equal(note.hidden, false);
  assert.equal(warning['aria-expanded'], 'true');
  assert.equal(cilantro.children.some(child => child.className === 'unit-warning'), false);
});


test('ingredient sort is display-only and grouping toggles all compatible rows', () => {
  const { panel } = fixture();
  panel.items = [
    {key:'z', text:'1 zucchini'},
    {key:'c1', text:'1/2 cup fresh cilantro'},
    {key:'c2', text:'1/2 cup chopped cilantro'},
  ];
  panel.selected = new Set(['z', 'c1', 'c2']);
  panel.shoppingSettings = {enabled:true, combine:true};
  panel.shoppingDetails = {
    z: {name:'zucchini', combine_group:['zucchini', 'each']},
    c1: {name:'fresh cilantro', combine_group:['Fresh cilantro', 'fl oz']},
    c2: {name:'chopped cilantro', combine_group:['Fresh cilantro', 'fl oz']},
  };
  const order = () => [...panel.quantityLines.keys()].map(item => item.key);
  panel.renderIngredients();
  assert.deepEqual(order(), ['z', 'c1', 'c2']);
  const plan = panel.quantityPlanKey();
  panel.$('#ingredient-sort').value = 'alphabetical';
  panel.renderIngredients();
  assert.deepEqual(order(), ['c2', 'c1', 'z']);
  assert.equal(panel.quantityPlanKey(), plan);
  const buttons = panel.combineButtons.get('["Fresh cilantro","fl oz"]');
  assert.equal(buttons[0]['aria-checked'], 'true');
  buttons[0].onclick();
  assert.equal(buttons[1]['aria-checked'], 'false');
  assert.equal(JSON.stringify(panel.combineOverrides(panel.selectedIngredientKeys())), '{"c1":false,"c2":false}');
  assert.notEqual(panel.quantityPlanKey(), plan);
});


test('checking an ingredient keeps its preview in place while regrouping', async () => {
  const { panel } = fixture();
  const ingredient = {key:'cilantro', text:'1/2 cup cilantro'};
  panel.items = [ingredient];
  panel.shoppingSettings = {enabled:true};
  panel.$('#show-quantities').checked = true;
  panel.previewContext = JSON.stringify(['account', panel.dates()]);
  panel.shoppingDetails = {cilantro:{quantity:{text:'1 bunch of cilantro'}}};
  const request = deferred();
  panel.action = () => request.promise;
  panel.renderIngredients();
  const row = panel.$('#ingredients').children[0];
  const quantity = panel.quantityLines.get(ingredient);
  const previous = quantity.textContent;
  panel.selected.add(ingredient.key);
  const update = panel.refreshIngredientQuantities();
  assert.equal(quantity.textContent, previous);
  assert.equal(panel.$('#shopping-quantity-status').hidden, true);
  assert.equal(panel.$('#ingredients').children[0], row);
  request.resolve({revision:'current', rows:[{
    keys:['cilantro'], text:'1 bunch of cilantro', sources:[ingredient],
  }]});
  await update;
  assert.equal(quantity.textContent, '1 bunch of cilantro');
});

test('recipe opens in a dialog even with editing disabled', async () => {
  const {panel} = fixture();
  panel.accounts[0].allow_edits = false;
  panel.action = async () => ({recipe:{id:'r', title:'Soup', ingredients:'2 carrots'}});
  await panel.showRecipe('r');
  assert.equal(panel.$('#recipe-dialog').open, true);
  assert.equal(panel.$('#recipe-title').textContent, 'Soup');
  assert.equal(panel.$('#recipe').children[1].textContent, '2 carrots');
});

test('shopping failures and uncertain lines are shown beside the add button', async () => {
  const {panel} = fixture();
  panel.items = [{key:'a', text:'1 apple'}];
  panel.selected.add('a');
  panel.previewContext = JSON.stringify(['account', panel.dates()]);
  panel.$('#todo').value = 'todo.groceries';
  panel.action = async () => { throw new Error('List unavailable'); };
  await panel.submitShoppingList();
  assert.match(panel.$('#import-result').textContent, /List unavailable/);
  panel.action = async () => ({added_keys:[], skipped_keys:[], uncertain_keys:['a'], detail:'HTTP 403. Check permissions.', not_attempted_keys:[]});
  await panel.submitShoppingList();
  assert.match(panel.$('#import-result').textContent, /HTTP 403.*Could not confirm 1 apple/);
  assert.equal(panel.selected.has('a'), true);
});

test('Skylight uses the displayed dates and waits for explicit publication', async () => {
  const {panel} = fixture();
  panel.$('#end').value = '2026-10-26';
  panel.$('#skylight-frame').value = 'kitchen';
  panel.previewContext = JSON.stringify(['account', panel.dates()]);
  const calls = [];
  panel.action = async (service, data) => {
    calls.push(service);
    if (service === 'get_skylight_frames') return {frames:[{id:'kitchen',name:'Kitchen'}]};
    assert.equal(data.start_date, '2026-10-20');
    assert.equal(data.end_date, '2026-10-26');
    if (service === 'preview_skylight_sync') return {revision:'fresh',rows:[{title:'Soup',status:'publish'}]};
    assert.equal(data.revision, 'fresh');
    return {added:1};
  };
  await panel.openSkylight();
  assert.deepEqual(calls, ['get_skylight_frames', 'preview_skylight_sync']);
  assert.equal(panel.$('#publish-skylight').disabled, false);
  await panel.previewSkylight(true);
  assert.equal(calls.at(-1), 'publish_skylight_meals');
  assert.match(panel.$('#skylight-status').textContent, /1 scheduled/);
});

test('Skylight identifies the failed dinner and prevents immediate replay', async () => {
  const {panel} = fixture();
  panel.$('#skylight-frame').value = 'kitchen';
  panel.action = async service => service === 'preview_skylight_sync'
    ? {revision:'fresh', rows:[{status:'publish', title:'Soup'}]}
    : {added:0, uncertain:'Soup', date:'2026-12-13', detail:'Creating the Skylight recipe failed. HTTP 422.'};
  await panel.previewSkylight();
  assert.match(panel.$('#skylight-status').textContent, /1 ready for Dinner/);
  await panel.previewSkylight(true);
  assert.match(panel.$('#skylight-status').textContent, /Soup.*2026-12-13.*Creating the Skylight recipe.*HTTP 422/);
  assert.equal(panel.$('#publish-skylight').disabled, true);
});

test('missing recipe recovery requires its own preview and explicit publish', async () => {
  const {panel} = fixture();
  panel.$('#skylight-frame').value = 'kitchen';
  const calls = [];
  panel.action = async (service, data) => {
    calls.push([service, data.retry_missing]);
    if (service === 'preview_skylight_sync') return {revision:'fresh',rows:[{status:'publish',title:'Soup'}]};
    return {added:1};
  };
  await panel.previewSkylight();
  panel.$('#retry-skylight').checked = true;
  await panel.previewSkylight(true);
  assert.equal(calls.length, 1);
  await panel.previewSkylight();
  assert.equal(panel.$('#publish-skylight').textContent, 'Retry missing recipes');
  await panel.previewSkylight(true);
  assert.deepEqual(calls.slice(1), [['preview_skylight_sync', true], ['publish_skylight_meals', true]]);
});
