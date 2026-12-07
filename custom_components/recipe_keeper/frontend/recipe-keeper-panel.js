/* Self-contained HA panel. Recipe text is always inserted as text, never HTML. */
class RecipeKeeperPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.accounts = [];
    this.items = [];
    this.selected = new Set();
    this.recipe = null;
    this.pendingEdit = null;
    this.pendingImport = null;
  }
  set hass(value) {
    this._hass = value;
    if (this.isConnected && !this.started) this.start();
    const menu = this.shadowRoot.querySelector("ha-menu-button");
    if (menu) menu.hass = value;
  }
  connectedCallback() { if (this._hass && !this.started) this.start(); }
  $(selector) { return this.shadowRoot.querySelector(selector); }
  node(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  async action(service, data = {}, account = true) {
    const result = await this._hass.callWS({ type: "call_service", domain: "recipe_keeper", service, service_data: account ? { config_entry_id: this.$("#account").value, ...data } : data, return_response: true });
    return result.response ?? result;
  }
  message(text, error = false) {
    this.$("#message").textContent = text;
    this.$("#message").classList.toggle("error", error);
  }
  async task(function_) {
    try { await function_(); }
    catch (error) { this.message(error.message || "The request could not finish. Refresh or check the saved operation before retrying.", true); }
  }
  today() {
    const parts = new Intl.DateTimeFormat("en", { timeZone: this._hass.config.time_zone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
    const get = type => parts.find(part => part.type === type).value;
    return `${get("year")}-${get("month")}-${get("day")}`;
  }
  dates() { return { start_date: this.$("#start").value, end_date: this.$("#end").value }; }
  uuid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16)); bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
    const hex = [...bytes].map(value => value.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
  }
  savedEdits() { try { const value = JSON.parse(localStorage.getItem("recipe_keeper_pending_edits") || "[]"); return Array.isArray(value) ? value.filter(row => row && typeof row.operation_id === "string" && ["recipe", "meal"].includes(row.kind) && typeof row.account === "string").slice(-100) : []; } catch { return []; } }
  rememberEdit(operation_id, kind, account) {
    const rows = this.savedEdits();
    if (!rows.some(row => row.operation_id === operation_id)) rows.push({ operation_id, kind, account });
    localStorage.setItem("recipe_keeper_pending_edits", JSON.stringify(rows)); this.renderSavedEdits();
  }
  forgetEdit(operation_id) { localStorage.setItem("recipe_keeper_pending_edits", JSON.stringify(this.savedEdits().filter(row => row.operation_id !== operation_id))); this.renderSavedEdits(); }
  renderSavedEdits() {
    const container = this.$("#saved-edits"); if (!container) return; container.replaceChildren();
    for (const row of this.savedEdits().filter(row => row.account === this.$("#account").value)) {
      const line = this.node("div", undefined, "toolbar"); line.append(this.node("span", `Saved ${row.kind} edit awaiting confirmation`, "muted"));
      const check = this.node("button", "Check saved edit"); check.onclick = () => this.task(async () => {
        const result = await this.action("reconcile_edit", { config_entry_id: row.account, operation_id: row.operation_id });
        if (["confirmed", "conflict", "cancelled"].includes(result.state)) { this.forgetEdit(row.operation_id); this.message(result.state === "confirmed" ? "Saved edit confirmed." : result.state === "cancelled" ? "The saved edit was cancelled before upload." : "The saved edit conflicts with another change. Reopen the record to review it."); await this.loadWeek(); }
        else this.message("This edit is still unconfirmed. It has not been automatically retried.");
      }); line.append(check); container.append(line);
    }
  }
  canEdit() { return this._hass.user?.is_admin && this.accounts.find(account => account.config_entry_id === this.$("#account").value)?.allow_edits === true; }
  start() {
    this.started = true;
    this.shadowRoot.innerHTML = `
      <style>
        :host{display:block;height:100%;overflow:auto;background:var(--primary-background-color,#f6f8fb);color:var(--primary-text-color,#172832);font-family:var(--primary-font-family,sans-serif);font-size:16px}
        *{box-sizing:border-box} header{display:flex;align-items:center;gap:12px;padding:12px 20px;border-bottom:1px solid var(--divider-color,#dae2e5);background:var(--card-background-color,#fff)} h1{font-size:24px;font-weight:550;margin:0;flex:1}main{max-width:1280px;margin:auto;padding:24px}h2{font-size:21px;font-weight:550;margin:0 0 16px}h3{font-size:18px;margin:18px 0 10px}.controls,.row,.toolbar{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.controls{margin-bottom:20px}.controls label{display:grid;gap:5px;font-size:13px}.row>*:first-child{flex:1}.workspace{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(320px,.9fr);gap:32px}.shopping{border-left:1px solid var(--divider-color,#dae2e5);padding-left:28px}input,select,textarea,button{font:inherit}input:not([type=checkbox]),select,textarea{border:1px solid var(--divider-color,#bccbd0);border-radius:5px;background:var(--card-background-color,#fff);color:inherit;padding:9px;max-width:100%}textarea{width:100%;min-height:92px;resize:vertical}button{border:1px solid var(--divider-color,#bccbd0);border-radius:5px;padding:9px 13px;background:var(--card-background-color,#fff);color:inherit;cursor:pointer}button.primary{background:var(--primary-color,#1c626c);color:var(--text-primary-color,#fff);border-color:transparent}button:disabled{opacity:.45;cursor:default}button:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible{outline:3px solid var(--primary-color,#1c626c);outline-offset:2px}.danger{color:var(--error-color,#b23b3b)}.muted{color:var(--secondary-text-color,#526575);font-size:14px}#message{min-height:24px;margin-bottom:16px;white-space:pre-wrap}.error{color:var(--error-color,#b23b3b)}.meal{padding:12px 0;border-bottom:1px solid var(--divider-color,#dae2e5)}.meal .date{font-size:13px;color:var(--secondary-text-color,#526575)}.link{border:0;padding:3px 0;background:none;text-align:left;color:var(--primary-color,#1c626c)}#results{display:grid;gap:5px;margin:12px 0}#recipe{margin-top:24px;border-top:2px solid var(--primary-color,#1c626c);padding-top:20px}.copy{white-space:pre-wrap;line-height:1.65;max-width:72ch}.ingredient{display:flex;align-items:flex-start;gap:12px;padding:11px 0;border-bottom:1px solid var(--divider-color,#dae2e5);cursor:pointer}.ingredient input{margin-top:5px;accent-color:var(--primary-color,#1c626c);width:19px;height:19px;flex:none}.ingredient .text{line-height:1.45}.ingredient .detail{display:block;margin-top:3px;color:var(--secondary-text-color,#526575);font-size:12px}.pantry{color:var(--secondary-text-color,#526575)}#issues{color:var(--warning-color,#9b6a12);font-size:14px;line-height:1.5}.toolbar{margin:16px 0}#partial{margin:12px 0;display:none}#partial input{margin-right:8px}dialog{background:var(--card-background-color,#fff);color:var(--primary-text-color,#172832);border:1px solid var(--divider-color,#dae2e5);border-radius:10px;width:min(680px,95vw);max-height:90vh;padding:24px}dialog::backdrop{background:rgba(0,0,0,.45)}dialog form,#edit-fields{display:grid;gap:14px}dialog label{display:grid;gap:5px;font-size:14px}dialog .buttons{display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap;margin-top:8px}.edit-message{white-space:pre-wrap;font-size:14px}#edit-status{display:none}#search{flex:1;min-width:150px}#todo{width:100%}@media(max-width:800px){main{padding:18px}.workspace{grid-template-columns:1fr;gap:24px}.shopping{padding:24px 0 0;border-left:0;border-top:1px solid var(--divider-color,#dae2e5)}header{padding:10px}h1{font-size:21px}.controls{gap:9px}.controls label{flex:1;min-width:140px}}@media(prefers-reduced-motion:reduce){*{scroll-behavior:auto}}
        .ingredient{flex-wrap:wrap}.ingredient-choice{display:flex;align-items:flex-start;gap:12px;flex:1;min-width:180px;cursor:pointer}.ingredient button{font-size:13px;padding:6px 10px;align-self:center}#pantry{margin:18px 0;padding:12px 0;border-top:1px solid var(--divider-color,#dae2e5);border-bottom:1px solid var(--divider-color,#dae2e5)}#pantry summary{cursor:pointer;font-weight:550}#pantry .pantry-form{align-items:flex-end}#pantry .pantry-form label{display:grid;gap:6px;flex:1;font-size:14px}#staples{list-style:none;padding:0;margin:12px 0 0;max-height:180px;overflow:auto}#staples li{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:5px 0}#staples button{font-size:13px;padding:5px 9px}
        #pantry-form[hidden],#pantry-readonly[hidden]{display:none}#staples span{overflow-wrap:anywhere;min-width:0}#staples button{flex:none}
        #panel-menu{position:relative}#panel-menu summary{cursor:pointer;padding:8px;white-space:nowrap}
        #panel-menu button{position:absolute;right:0;top:100%;z-index:1;white-space:nowrap}
        #shopping-settings fieldset{min-width:0;border:1px solid var(--divider-color,#dae2e5);padding:12px}
        #shopping-settings label.toggle{display:flex;align-items:center}
        #products{display:grid;gap:12px}#products summary{cursor:pointer;padding:6px 0}
        #shopping-plan-rows{padding-left:20px}#shopping-plan-rows li{margin:10px 0}
        .shopping-row-title{display:flex;gap:12px;align-items:baseline;justify-content:space-between}
        .shopping-row-menu{flex:none}
        .shopping-row-menu summary{cursor:pointer;padding:4px 8px;font-size:20px}
        .shopping-row-menu label{display:flex;align-items:center;gap:6px}
      </style>
      <header><ha-menu-button></ha-menu-button><h1>Recipe Keeper</h1><select id="account" aria-label="Recipe Keeper account"></select>
        <details id="panel-menu"><summary aria-label="Recipe Keeper menu">Menu ⋮</summary>
          <button id="open-shopping-settings" type="button">Recipe Keeper settings</button>
        </details></header>
      <main><div id="message" role="status" aria-live="polite"></div><div id="saved-edits"></div>
        <div class="controls"><label>From<input id="start" type="date"></label><label>Through<input id="end" type="date"></label><button id="refresh">Refresh meal plan</button><span id="freshness" class="muted"></span></div>
        <div class="workspace"><section aria-label="Meals and recipes"><div class="row"><h2>Meal plan</h2><button id="new-meal">Plan meal</button></div><div id="meals"></div>
          <h2 style="margin-top:28px">Your recipes</h2><form id="search-form" class="row"><input id="search" type="search" placeholder="Search recipes or ingredients" aria-label="Search recipes"><button type="submit">Search</button><button id="new-recipe" type="button">New recipe</button></form><div id="results"></div><div id="recipe" hidden></div>
        </section><section class="shopping" aria-label="Shopping ingredients"><h2>Choose what to buy</h2><p class="muted">Pantry staples stay unchecked. Include or leave out any ingredient for this shop.</p><details id="pantry" open><summary>Pantry staples <span id="pantry-count" class="muted"></span></summary><p class="muted">Save ingredients you usually have, such as olive oil or salt.</p><form id="pantry-form" class="toolbar pantry-form"><label>Ingredient name<input id="staple-name" type="text" maxlength="100" placeholder="e.g. olive oil" required></label><button id="add-staple" type="submit">Add staple</button></form><p id="pantry-readonly" class="muted" hidden>An administrator can change pantry staples.</p><ul id="staples" aria-label="Saved pantry staples"></ul></details><div id="issues"></div><label id="partial"><input type="checkbox" id="acknowledge">I reviewed the skipped meals; import the available ingredients.</label><div class="toolbar"><label><input id="hide-staples" type="checkbox"> Hide pantry staples</label><button id="select-all">Select all</button><button id="clear">Clear</button><span id="selection-count" class="muted"></span></div><div id="ingredients"></div><div class="toolbar"><label style="width:100%">Shopping list<select id="todo"></select></label><span id="todo-save-note" class="muted" hidden>Your selection is saved for this account.</span><button class="primary" id="import">Add selected ingredients</button></div><p id="import-result" class="muted" role="status"></p></section></div>
      </main>
      <dialog id="shopping-settings" aria-labelledby="shopping-settings-title">
        <form id="shopping-settings-form">
          <h2 id="shopping-settings-title">Shopping settings</h2>
          <div id="shopping-toggles"></div>
          <h3>Jerry’s Foods sizes and ingredient aliases</h3>
          <p class="muted">Add alternate names for the same item. Set a package size to suggest how many to buy.</p>
          <label>Find a store size or alias<input id="product-search" type="search" autocomplete="off"></label>
          <div id="products"></div>
          <div class="toolbar"><button id="add-product" type="button">Add ingredient group</button></div>
          <p id="shopping-settings-status" role="status"></p>
          <div class="buttons"><button id="close-shopping-settings" type="button">Close</button><button id="save-shopping-settings" class="primary" type="submit">Save settings</button></div>
        </form>
      </dialog>
      <dialog id="shopping-plan" aria-labelledby="shopping-plan-title">
        <h2 id="shopping-plan-title">Shopping quantities</h2>
        <p id="shopping-plan-destination" class="muted"></p>
        <ul id="shopping-plan-rows"></ul>
        <p id="shopping-plan-status" role="status"></p>
        <div class="buttons"><button id="close-shopping-plan" type="button">Back</button><button id="confirm-shopping-plan" class="primary" type="button">Add to shopping list</button></div>
      </dialog>
      <dialog id="edit"><form id="edit-form"><h2 id="edit-title"></h2><div id="edit-fields"></div><div id="edit-message" class="edit-message" role="status"></div><div class="buttons"><button type="button" id="delete" class="danger">Delete</button><button type="button" id="cancel">Close</button><button type="button" id="edit-status">Check saved edit</button><button type="submit" class="primary" id="save">Save changes</button></div></form></dialog>`;
    this.$("ha-menu-button").hass = this._hass;
    const start = this.today();
    this.$("#start").value = start;
    const end = new Date(`${start}T12:00:00`); end.setDate(end.getDate() + 6);
    this.$("#end").value = `${end.getFullYear()}-${String(end.getMonth()+1).padStart(2,"0")}-${String(end.getDate()).padStart(2,"0")}`;
    this.$("#refresh").onclick = () => this.task(() => this.loadWeek(true));
    this.$("#account").onchange = () => { this.editorSequence = (this.editorSequence || 0) + 1; this.$("#edit").close(); this.recipe = null; this.$("#recipe").hidden = true; this.items = []; this.selected.clear(); this.previewContext = null; this.renderIngredients(); this.$("#staple-name").value = ""; this.renderPantry(); this.task(async () => { await this.loadWeek(); await this.search(); }); };
    this.$("#pantry-form").onsubmit = event => { event.preventDefault(); this.task(() => this.savePantry()); };
    this.$("#search-form").onsubmit = event => { event.preventDefault(); this.task(() => this.search()); };
    this.$("#hide-staples").onchange = () => this.renderIngredients();
    this.$("#select-all").onclick = () => { this.selected = new Set(this.visibleIngredients().map(item => item.key)); this.renderIngredients(); };
    this.$("#clear").onclick = () => { this.selected.clear(); this.renderIngredients(); };
    this.$("#todo-save-note").hidden = !this._hass.user?.is_admin;
    this.$("#todo").onchange = () => this.task(() => this.saveShoppingList());
    this.$("#import").onclick = () => this.task(() => this.shoppingSettings?.enabled
      ? this.previewShoppingPlan() : this.importIngredients());
    this.$("#open-shopping-settings").onclick = () => this.task(() => this.openShoppingSettings());
    this.$("#close-shopping-settings").onclick = () => this.$("#shopping-settings").close();
    this.$("#add-product").onclick = () => {
      this.$("#product-search").value = "";
      this.addProduct({});
      this.filterProducts();
    };
    this.$("#product-search").oninput = () => this.filterProducts();
    this.$("#shopping-settings-form").onsubmit = event => {
      event.preventDefault();
      this.saveShoppingSettings();
    };
    this.$("#close-shopping-plan").onclick = () => this.$("#shopping-plan").close();
    this.$("#confirm-shopping-plan").onclick = () => this.confirmShoppingPlan();
    this.$("#new-meal").onclick = () => this.task(() => this.edit("meal"));
    this.$("#new-recipe").onclick = () => this.task(() => this.edit("recipe"));
    this.$("#cancel").onclick = () => { this.editorSequence = (this.editorSequence || 0) + 1; this.$("#edit").close(); };
    this.$("#edit").oncancel = () => { this.editorSequence = (this.editorSequence || 0) + 1; };
    this.$("#edit-form").onsubmit = event => { event.preventDefault(); this.task(() => this.save()); };
    this.$("#delete").onclick = () => this.task(() => this.save(true));
    this.$("#edit-status").onclick = () => this.task(() => this.checkEdit());
    this.task(async () => {
      const result = await this.action("get_accounts", {}, false);
      this.accounts = result.accounts;
      for (const account of this.accounts) { const option = this.node("option", account.title); option.value = account.config_entry_id; this.$("#account").append(option); }
      if (!this.accounts.length) { this.message("Connect Recipe Keeper in Settings → Devices & services to get started."); return; }
      this.renderPantry();
      await this.loadWeek();
      await this.search();
    });
  }
  async loadWeek(force = false, preserveChoices = false) {
    const accountId = this.$("#account").value;
    const dates = this.dates(); const sequence = this.weekSequence = (this.weekSequence || 0) + 1;
    this.$("#import").disabled = true;
    const listSave = this.savingList ? null : this.listSave;
    let accounts;
    if (force) { accounts = (await this.action("get_accounts", {}, false)).accounts; await this.action("refresh", { config_entry_id: accountId }); }
    const [plan, preview] = await Promise.all([this.action("get_meal_plan", { ...dates, config_entry_id: accountId }), this.action("preview_ingredients", { ...dates, config_entry_id: accountId })]);
    if (accountId !== this.$("#account").value || sequence !== this.weekSequence) return;
    if (accounts && listSave === this.listSave && !this.savingList) this.accounts = accounts;
    const settings = this.accounts.find(item => item.config_entry_id === accountId)?.shopping_settings;
    this.shoppingSettings = settings;
    if (this.shoppingSettingsAccount !== accountId) {
      this.$("#hide-staples").checked = settings?.hide_staples ?? false;
      this.shoppingSettingsAccount = accountId;
    }
    this.$("#import").textContent = settings?.enabled ? "Review shopping quantities" : "Add selected ingredients";
    const context = JSON.stringify([accountId, dates]);
    const preserve = preserveChoices && context === this.previewContext;
    const previousItems = new Map(this.items.map(item => [item.key, item]));
    const previousSelected = this.selected;
    const todo = this.$("#todo").value;
    const acknowledged = this.$("#acknowledge").checked;
    this.$("#new-meal").disabled = !this.canEdit(); this.$("#new-recipe").disabled = !this.canEdit();
    this.$("#freshness").textContent = preview.stale ? "Cached data. Reconnect before importing." : "Synced with Recipe Keeper";
    this.$("#meals").replaceChildren();
    for (const meal of plan.items) {
      const row = this.node("div", undefined, "meal");
      row.append(this.node("div", `${meal.date} · ${meal.meal_type}`, "date"));
      const content = this.node("div", undefined, "row"); const title = this.node("button", meal.title, "link");
      title.onclick = () => meal.recipe ? this.task(() => this.showRecipe(meal.recipe.id)) : this.message("This meal has no unique recipe match. Review its title in Recipe Keeper."); content.append(title);
      if (this.canEdit()) { const edit = this.node("button", "Edit meal"); edit.onclick = () => this.task(() => this.edit("meal", meal.id)); content.append(edit); }
      row.append(content); this.$("#meals").append(row);
    }
    if (!plan.items.length) this.$("#meals").append(this.node("p", "No meals planned in this date range.", "muted"));
    this.previewContext = context;
    this.items = preview.items;
    this.selected = new Set(preview.items.filter(item => {
      const previous = previousItems.get(item.key);
      if (!preserve || !previous) return item.selected;
      return previousSelected.has(item.key) && !(!previous.pantry_match && item.pantry_match);
    }).map(item => item.key));
    this.$("#issues").replaceChildren();
    for (const issue of preview.issues) { const meal = plan.items.find(item => item.id === issue.meal_id); this.$("#issues").append(this.node("p", `${meal?.title || "Meal"}: ${issue.reason}`)); }
    const issueReview = JSON.stringify(preview.issues.map(issue => ({ ...issue, title: plan.items.find(meal => meal.id === issue.meal_id)?.title })));
    this.$("#partial").style.display = preview.issues.length ? "block" : "none"; this.$("#acknowledge").checked = preserve && acknowledged && issueReview === this.issueReview;
    this.issueReview = issueReview;
    this.renderIngredients();
    this.$("#todo").replaceChildren();
    for (const [id, state] of Object.entries(this._hass.states).filter(([id]) => id.startsWith("todo."))) { const option = this.node("option", state.attributes.friendly_name || id); option.value = id; this.$("#todo").append(option); }
    const account = this.accounts.find(item => item.config_entry_id === this.$("#account").value);
    if (account?.todo_entity && this._hass.states[account.todo_entity]) this.$("#todo").value = account.todo_entity;
    if (preserve && this._hass.states[todo]) this.$("#todo").value = todo;
    if (this.savingList?.accountId === accountId && this._hass.states[this.savingList.todoEntity]) {
      this.$("#todo").value = this.savingList.todoEntity;
    }
    this.$("#import").disabled = preview.stale || !this._hass.user?.is_admin;
    this.pendingImport = null;
    this.renderSavedEdits();
    this.renderPantry();
    if (force && this.recipe) await this.showRecipe(this.recipe.id);
    this.message("");
  }
  async saveShoppingList() {
    const select = this.$("#todo");
    const accountId = this.$("#account").value;
    const account = this.accounts.find(item => item.config_entry_id === accountId);
    const todoEntity = select.value;
    if (!this._hass.user?.is_admin || !account || !todoEntity || this.savingList) return;

    this.listSave = (this.listSave || 0) + 1;
    this.savingList = { accountId, todoEntity };
    select.disabled = true;
    try {
      const result = await this.action("set_default_shopping_list", {
        config_entry_id: accountId,
        todo_entity: todoEntity,
      });
      account.todo_entity = result.todo_entity;
      if (this.$("#account").value === accountId) {
        select.value = result.todo_entity;
        this.message("Default shopping list saved.");
      }
    } catch (error) {
      if (this.$("#account").value === accountId) {
        select.value = account.todo_entity || "";
        if (!select.value) select.selectedIndex = 0;
      }
      throw error;
    } finally {
      this.savingList = null;
      select.disabled = false;
    }
  }
  visibleIngredients() { return this.$("#hide-staples").checked ? this.items.filter(item => !item.pantry_match) : this.items; }
  selectedIngredientKeys() { return this.visibleIngredients().filter(item => this.selected.has(item.key)).map(item => item.key); }
  renderIngredients() {
    this.$("#hide-staples").disabled = !!this.importInFlight;
    const list = this.$("#ingredients"); list.replaceChildren();
    for (const item of this.visibleIngredients()) {
      const row = this.node("div", undefined, `ingredient${item.pantry_match ? " pantry" : ""}`);
      const label = this.node("label", undefined, "ingredient-choice");
      const checkbox = this.node("input"); checkbox.type = "checkbox"; checkbox.checked = this.selected.has(item.key);
      checkbox.onchange = () => { checkbox.checked ? this.selected.add(item.key) : this.selected.delete(item.key); this.selectionCount(); };
      const copy = this.node("span", item.text, "text"); copy.append(this.node("span", `${item.recipe_title}${item.pantry_match ? ` · Pantry: ${item.pantry_match}` : ""}`, "detail")); label.append(checkbox, copy); row.append(label);
      if (this._hass.user?.is_admin && !item.pantry_match) {
        const staple = this.node("button", "Add staple"); staple.type = "button"; staple.disabled = !!(this.pantryBusy || this.importInFlight);
        staple.onclick = () => this.prepareStaple(item); row.append(staple);
      }
      list.append(row);
    }
    if (this.items.length && !this.visibleIngredients().length) list.append(this.node("p", "All ingredients are pantry staples. Uncheck Hide pantry staples to show them.", "muted"));
    if (!this.items.length) list.append(this.node("p", "Plan a meal with a matched recipe to preview its ingredients.", "muted"));
    this.selectionCount();
  }
  selectionCount() { const visible = this.visibleIngredients(); const hidden = this.items.length - visible.length; this.$("#selection-count").textContent = `${this.selectedIngredientKeys().length} of ${visible.length} selected${hidden ? ` · ${hidden} pantry staples hidden` : ""}`; }
  renderPantry() {
    const staples = this.accounts.find(account => account.config_entry_id === this.$("#account").value)?.pantry_staples || [];
    const admin = !!this._hass.user?.is_admin;
    this.$("#pantry-count").textContent = `(${staples.length})`;
    this.$("#pantry-form").hidden = !admin;
    this.$("#pantry-readonly").hidden = admin;
    this.$("#staple-name").disabled = this.$("#add-staple").disabled = !!(this.pantryBusy || this.importInFlight);
    const list = this.$("#staples"); list.replaceChildren();
    for (const name of staples) {
      const row = this.node("li"); row.append(this.node("span", name));
      if (admin) { const remove = this.node("button", "Remove"); remove.type = "button"; remove.disabled = !!(this.pantryBusy || this.importInFlight); remove.setAttribute("aria-label", `Remove ${name} from pantry staples`); remove.onclick = () => this.task(() => this.savePantry(true, name)); row.append(remove); }
      list.append(row);
    }
    if (!staples.length) list.append(this.node("li", "No pantry staples saved yet.", "muted"));
  }
  prepareStaple(item) {
    if (this.pantryBusy || this.importInFlight || !this._hass.user?.is_admin) return;
    this.$("#pantry").open = true;
    const input = this.$("#staple-name"); input.value = item.pantry_suggestion || item.text.slice(0, 100); input.focus(); input.select();
  }
  async savePantry(remove = false, ingredient = this.$("#staple-name").value) {
    if (this.pantryBusy || this.importInFlight || !this._hass.user?.is_admin) return;
    if (!ingredient.trim()) { this.message("Enter an ingredient name, such as olive oil.", true); return; }
    const accountId = this.$("#account").value;
    this.pantryBusy = true; this.renderPantry(); this.renderIngredients(); this.$("#import").disabled = true;
    try {
      const result = await this.action(remove ? "remove_pantry_staple" : "add_pantry_staple", { config_entry_id: accountId, ingredient });
      const account = this.accounts.find(account => account.config_entry_id === accountId);
      if (account) account.pantry_staples = result.pantry_staples;
      if (accountId !== this.$("#account").value) return;
      if (!remove) this.$("#staple-name").value = "";
      this.renderPantry();
      await this.loadWeek(false, true);
      if (accountId === this.$("#account").value) this.message(remove ? "Pantry staple removed. Check any ingredients you want to buy." : "Pantry staple saved. Matching ingredients stay unchecked.");
    } finally { this.pantryBusy = false; this.renderPantry(); this.renderIngredients(); }
  }
  async search() {
    const account = this.$("#account").value; const sequence = this.searchSequence = (this.searchSequence || 0) + 1;
    const result = await this.action("search_recipes", { config_entry_id: account, query: this.$("#search").value, limit: 100 });
    if (account !== this.$("#account").value || sequence !== this.searchSequence) return;
    this.$("#results").replaceChildren();
    for (const recipe of result.items) { const button = this.node("button", recipe.title, "link"); button.onclick = () => this.task(() => this.showRecipe(recipe.id)); this.$("#results").append(button); }
    if (!result.items.length) this.$("#results").append(this.node("p", "No matching recipes.", "muted"));
  }
  async showRecipe(id) {
    const account = this.$("#account").value; const sequence = this.recipeSequence = (this.recipeSequence || 0) + 1;
    const { recipe } = await this.action("get_recipe", { config_entry_id: account, recipe_id: id });
    if (account !== this.$("#account").value || sequence !== this.recipeSequence) return;
    this.recipe = recipe;
    const container = this.$("#recipe"); container.hidden = false; container.replaceChildren(this.node("h2", recipe.title));
    if (recipe.serving_size) container.append(this.node("p", recipe.serving_size, "muted"));
    for (const [label, value] of [["Ingredients", recipe.ingredients], ["Directions", recipe.directions], ["Notes", recipe.notes], ["Source", recipe.source]]) {
      if (value) container.append(this.node("h3", label), this.node("div", value, "copy"));
    }
    if (this.canEdit()) {
      const controls = this.node("div", undefined, "toolbar"); const plan = this.node("button", "Plan this recipe"); plan.onclick = () => this.task(() => this.edit("meal", null, { title: recipe.title }));
      const edit = this.node("button", "Edit recipe"); edit.onclick = () => this.task(() => this.edit("recipe", recipe.id)); controls.append(plan, edit); container.append(controls);
    }
  }
  async openShoppingSettings() {
    const account = this.$("#account").value;
    if (!account) return;
    this.$("#panel-menu").open = false;
    const settings = await this.action("get_shopping_settings", { config_entry_id: account });
    if (account !== this.$("#account").value) return;
    this.settingsAccount = account;
    this.catalogVersion = settings.catalog_version;
    const admin = this._hass.user?.is_admin;
    const toggles = this.$("#shopping-toggles");
    toggles.replaceChildren();
    const labels = {
      enabled: "Review shopping quantities before adding",
      combine: "Combine matching ingredients",
      suggest_packages: "Suggest how many packages to buy",
      show_sources: "Show original recipe lines",
      hide_staples: "Hide pantry staples by default",
    };
    for (const [key, label] of Object.entries(labels)) {
      const row = this.node("label", undefined, "toggle");
      const checkbox = this.node("input");
      checkbox.type = "checkbox";
      checkbox.dataset.setting = key;
      checkbox.checked = settings[key];
      checkbox.disabled = !admin;
      row.append(checkbox, this.node("span", label));
      toggles.append(row);
    }
    this.$("#product-search").value = "";
    this.$("#products").replaceChildren();
    for (const product of settings.products) this.addProduct(product);
    this.$("#add-product").hidden = this.$("#save-shopping-settings").hidden = !admin;
    this.$("#shopping-settings-status").textContent = admin ? "" : "An administrator can change these settings.";
    if (!this.$("#shopping-settings").open) this.$("#shopping-settings").showModal();
  }
  filterProducts() {
    const normalize = value => value.toLowerCase().replaceAll("-", " ").trim();
    const query = normalize(this.$("#product-search").value);
    for (const card of this.$("#products").children) {
      const name = card.querySelector('[name="name"]').value;
      const aliases = card.querySelector('[name="aliases"]').value;
      card.hidden = !normalize(`${name} ${aliases}`).includes(query);
    }
  }
  addProduct(product) {
    const card = this.node("details");
    card.open = !product.name;
    card.dataset.product = "";
    card.dataset.source = product.source || "";
    const summary = this.node("summary", product.name || "New ingredient group");
    const fieldsBox = this.node("fieldset");
    card.append(summary, fieldsBox);
    const fields = [
      ["name", "Shopping name", product.name ?? ""],
      ["size", "Amount per package (optional)", product.size ?? "", "number"],
      ["unit", "Package amount unit", product.unit ?? "each", ["each", "oz", "fl oz", "cup", "tbsp", "tsp", "clove", "ml", "bunch"]],
      ["package", "Sold as", product.package ?? "pack", ["pack", "box", "bag", "can", "jar", "carton", "bunch", "bottle", "tub", "each"]],
    ];
    const admin = this._hass.user?.is_admin;
    for (const [key, label, value, type] of fields) {
      const row = this.node("label", label);
      const input = this.node(Array.isArray(type) ? "select" : "input");
      if (Array.isArray(type)) {
        for (const choice of type) {
          const option = this.node("option", choice);
          option.value = choice;
          input.append(option);
        }
      } else {
        input.type = type || "text";
        if (key === "size") { input.min = "0.001"; input.max = "10000"; input.step = "any"; }
        if (key === "name") {
          input.maxLength = 100;
          input.oninput = () => { summary.textContent = input.value || "New ingredient group"; };
        }
      }
      input.value = value;
      input.name = key;
      input.disabled = !admin;
      row.append(input);
      fieldsBox.append(row);
    }
    const aliasSection = this.node("fieldset");
    aliasSection.append(this.node("legend", "Aliases"));
    const aliasLabel = this.node("label", "Other names used in recipes");
    const aliasInput = this.node("textarea");
    aliasInput.name = "aliases";
    aliasInput.rows = 3;
    aliasInput.value = (product.aliases || []).join("\n");
    aliasInput.placeholder = "One name per line";
    aliasInput.disabled = !admin;
    aliasLabel.append(aliasInput);
    aliasSection.append(aliasLabel);
    fieldsBox.append(aliasSection);
    if (product.source?.startsWith("https://www.jerrysfoods.com/")) {
      const source = this.node("a", "Jerry’s Foods package listing");
      source.href = product.source;
      source.target = "_blank";
      source.rel = "noopener noreferrer";
      fieldsBox.append(source);
    }
    if (admin) {
      const remove = this.node("button", "Remove group");
      remove.type = "button";
      remove.onclick = () => card.remove();
      fieldsBox.append(remove);
    }
    this.$("#products").append(card);
  }
  async saveShoppingSettings() {
    const accountId = this.settingsAccount;
    const status = this.$("#shopping-settings-status");
    const saveButton = this.$("#save-shopping-settings");
    if (!this._hass.user?.is_admin || saveButton.disabled || accountId !== this.$("#account").value) return;
    const settings = Object.fromEntries(
      [...this.$("#shopping-toggles").querySelectorAll("input")].map(input => [input.dataset.setting, input.checked])
    );
    settings.catalog_version = this.catalogVersion;
    settings.products = [...this.$("#products").querySelectorAll("[data-product]")].map(card => {
      const field = key => card.querySelector(`[name="${key}"]`).value;
      return {
        name: field("name"),
        aliases: field("aliases").split(/[\n,]/).map(name => name.trim()).filter(Boolean),
        size: field("size") ? Number(field("size")) : null,
        unit: field("unit"),
        package: field("package"),
        source: card.dataset.source,
      };
    });
    saveButton.disabled = true;
    try {
      const saved = await this.action("save_shopping_settings", { config_entry_id: accountId, settings });
      const account = this.accounts.find(item => item.config_entry_id === accountId);
      if (account) account.shopping_settings = { enabled: saved.enabled, hide_staples: saved.hide_staples };
      if (accountId !== this.$("#account").value) return;
      this.shoppingSettings = account?.shopping_settings;
      this.$("#hide-staples").checked = saved.hide_staples;
      this.$("#import").textContent = saved.enabled ? "Review shopping quantities" : "Add selected ingredients";
      this.renderIngredients();
      this.$("#shopping-settings").close();
      this.message("Shopping settings saved.");
    } catch (error) {
      status.textContent = error.message || "Could not save shopping settings.";
    } finally {
      saveButton.disabled = false;
    }
  }
  async previewShoppingPlan() {
    const account = this.$("#account").value;
    const dates = this.dates();
    const selectedKeys = this.selectedIngredientKeys();
    const todoEntity = this.$("#todo").value;
    const context = JSON.stringify([account, dates]);
    if (context !== this.previewContext) {
      this.message("Refresh the meal plan after changing the account or date range.", true);
      return;
    }
    if (!selectedKeys.length || !todoEntity) {
      this.message("Select ingredients and a shopping list first.");
      return;
    }
    const result = await this.action("preview_shopping_quantities", {
      config_entry_id: account, ...dates, selected_keys: selectedKeys,
    });
    if (context !== JSON.stringify([this.$("#account").value, this.dates()]) ||
        todoEntity !== this.$("#todo").value ||
        JSON.stringify(selectedKeys) !== JSON.stringify(this.selectedIngredientKeys())) return;
    if (this.$("#shopping-plan").open) return;
    const datedRowKeys = new Set();
    this.shoppingPlan = { context, selectedKeys, todoEntity, revision: result.revision, datedRowKeys };
    const listName = this._hass.states?.[todoEntity]?.attributes?.friendly_name || todoEntity;
    this.$("#shopping-plan-destination").textContent = `Shopping list: ${listName}`;
    const list = this.$("#shopping-plan-rows");
    list.replaceChildren();
    for (const row of [...result.rows.filter(row => !row.review), ...result.rows.filter(row => row.review)]) {
      const item = this.node("li");
      const title = this.node("div", undefined, "shopping-row-title");
      const label = this.node("strong", row.text);
      title.append(label);
      if (row.meal_date_suffix) {
        const menu = this.node("details", undefined, "shopping-row-menu");
        const trigger = this.node("summary", "⋯");
        trigger.setAttribute("aria-label", `Options for ${row.text}`);
        const dateOption = this.node("label");
        const checkbox = this.node("input");
        checkbox.type = "checkbox";
        checkbox.onchange = () => {
          if (checkbox.checked) datedRowKeys.add(row.keys[0]);
          else datedRowKeys.delete(row.keys[0]);
          label.textContent = row.text + (checkbox.checked ? row.meal_date_suffix : "");
        };
        dateOption.append(checkbox, this.node("span", "Include meal date"));
        menu.append(trigger, dateOption);
        title.append(menu);
      }
      item.append(title);
      if (row.review) item.append(this.node("div", "Review quantity or alternatives", "muted"));
      else item.append(this.node("div", `Recipe total: ${row.needed}`, "muted"));
      if (row.package_reference) item.append(this.node("div", row.package_reference, "muted"));
      if (result.show_sources) {
        const details = this.node("details");
        details.append(this.node("summary", "Recipe lines"));
        for (const source of row.sources) {
          details.append(this.node("div", `${source.recipe_title}: ${source.text}`, "muted"));
        }
        item.append(details);
      }
      list.append(item);
    }
    const reviewCount = result.rows.filter(row => row.review).length;
    this.$("#shopping-plan-status").textContent = reviewCount
      ? `${reviewCount} original ingredient lines need review. Go back to change your selection.`
      : "";
    this.$("#shopping-plan").showModal();
  }
  async confirmShoppingPlan() {
    const { context, selectedKeys, todoEntity, revision, datedRowKeys } = this.shoppingPlan;
    const status = this.$("#shopping-plan-status");
    const button = this.$("#confirm-shopping-plan");
    if (button.disabled) return;
    if (context !== this.previewContext || todoEntity !== this.$("#todo").value ||
        JSON.stringify(selectedKeys) !== JSON.stringify(this.selectedIngredientKeys())) {
      status.textContent = "Your selection changed. Go back and preview again.";
      return;
    }
    button.disabled = true;
    try {
      if (await this.importIngredients(revision, [...datedRowKeys].sort())) this.$("#shopping-plan").close();
    } catch (error) {
      status.textContent = error.message || "Could not add the shopping quantities.";
    } finally {
      button.disabled = false;
    }
  }
  async importIngredients(planRevision = null, datedRowKeys = []) {
    if (this.pantryBusy || this.importInFlight || this.savingList) return;
    const context = JSON.stringify([this.$("#account").value, this.dates()]);
    if (context !== this.previewContext) { this.message("Refresh the meal plan after changing the account or date range.", true); return; }
    if (!this.selectedIngredientKeys().length) { this.message("Select at least one visible ingredient."); return; }
    if (!this.$("#todo").value) { this.message("Choose a shopping list first."); return; }
    const body = { config_entry_id: this.$("#account").value, ...this.dates(), selected_keys: this.selectedIngredientKeys(), todo_entity: this.$("#todo").value, acknowledge_issues: this.$("#acknowledge").checked };
    if (planRevision) body.plan_revision = planRevision;
    if (datedRowKeys.length) body.dated_row_keys = datedRowKeys;
    const fingerprint = JSON.stringify(body);
    if (!this.pendingImport || this.pendingImport.fingerprint !== fingerprint) this.pendingImport = { fingerprint, import_id: this.uuid() };
    this.importInFlight = true; this.$("#import").disabled = true; this.renderPantry(); this.renderIngredients();
    try {
      const result = await this.action("import_ingredients", { ...body, import_id: this.pendingImport.import_id });
      if (context !== JSON.stringify([this.$("#account").value, this.dates()])) return;
      this.$("#import-result").textContent = `${result.added_keys.length} added, ${result.skipped_keys.length} already imported. ${result.not_attempted_keys.length} not attempted.${result.uncertain_keys.length ? " Some additions could not be confirmed. Check the list before adding them manually." : ""}`;
      for (const key of [...result.added_keys, ...result.skipped_keys]) this.selected.delete(key);
      this.renderIngredients();
      return true;
    } finally { this.importInFlight = false; this.$("#import").disabled = false; this.renderPantry(); this.renderIngredients(); }
  }
  async edit(kind, id = null, defaults = {}) {
    if (!this.canEdit() || this.editInFlight) return;
    const account = this.$("#account").value; const sequence = this.editorSequence = (this.editorSequence || 0) + 1;
    const view = id ? await this.action("get_editing_view", { entity_type: kind, entity_id: id }) : { fields: { title: "", date: this.$("#start").value, meal_type: "Dinner", scale: "1", ...defaults } };
    if (account !== this.$("#account").value || sequence !== this.editorSequence) return;
    this.editSession = { kind, id, view, account }; this.pendingEdit = null;
    this.$("#edit-title").textContent = `${id ? "Edit" : "New"} ${kind}`;
    this.$("#edit-message").textContent = ""; this.$("#edit-status").style.display = "none";
    this.$("#edit-fields").replaceChildren();
    const fields = kind === "recipe" ? [["title", "Recipe name"], ["serving_size", "Servings"], ["ingredients", "Ingredients", true], ["directions", "Directions", true], ["notes", "Notes", true], ["source", "Source"]] : [["title", "Meal or recipe name"], ["date", "Date"], ["meal_type", "Meal type"], ["scale", "Serving scale"], ["notes", "Notes", true]];
    for (const [name, text, multiline] of fields) {
      const label = this.node("label", text); const input = this.node(multiline ? "textarea" : "input"); input.dataset.field = name; input.value = view.fields[name] ?? ""; if (name === "date") input.type = "date"; input.required = ["title", "date", "meal_type", "scale"].includes(name); label.append(input); this.$("#edit-fields").append(label);
    }
    this.$("#delete").hidden = !id; this.$("#save").disabled = false; this.$("#delete").disabled = false;
    this.$("#edit").showModal();
  }
  async save(deleting = false) {
    if (this.editInFlight || this.$("#save").disabled) return;
    const context = this.editSession; const { kind, id, view, account } = context;
    if (deleting && !window.confirm(`Delete ${view.fields.title}?`)) return;
    const changes = {};
    for (const input of this.shadowRoot.querySelectorAll("[data-field]")) if (!id || input.value !== (view.fields[input.dataset.field] ?? "")) changes[input.dataset.field] = input.value;
    if (!deleting && id && !Object.keys(changes).length) { this.$("#edit").close(); return; }
    const action = `${deleting ? "delete" : id ? "update" : "create"}_${kind}`;
    const body = { ...(id ? { [`${kind}_id`]: id, revision: view.revision } : {}), ...(!deleting ? { changes } : {}) };
    const fingerprint = JSON.stringify([action, body]);
    if (!this.pendingEdit || this.pendingEdit.fingerprint !== fingerprint) this.pendingEdit = { fingerprint, operation_id: this.uuid(), action, body };
    const pending = this.pendingEdit;
    this.rememberEdit(pending.operation_id, kind, account); this.editInFlight = true;
    this.$("#save").disabled = true; this.$("#delete").disabled = true;
    try { this.editOutcome(await this.action(action, { ...body, config_entry_id: account, operation_id: pending.operation_id }), context, pending); }
    catch (error) {
      if (["service_validation_error", "invalid_format", "unauthorized"].includes(error.code)) {
        this.forgetEdit(pending.operation_id); this.pendingEdit = null;
        this.$("#save").disabled = false; this.$("#delete").disabled = false;
        this.$("#edit-message").textContent = error.message || "The edit was rejected before upload. Correct the fields and try again.";
      } else { this.$("#edit-message").textContent = `${error.message || "The edit could not be confirmed."} Check the saved edit before retrying.`; this.$("#edit-status").style.display = "inline-block"; }
    }
    finally { this.editInFlight = false; }
  }
  async checkEdit() { const context = this.editSession, pending = this.pendingEdit; if (pending) this.editOutcome(await this.action("reconcile_edit", { config_entry_id: context.account, operation_id: pending.operation_id }), context, pending); }
  editOutcome(result, context, pending) {
    if (["confirmed", "cancelled"].includes(result.state)) this.forgetEdit(result.operation_id);
    if (context !== this.editSession || context.account !== this.$("#account").value) return;
    if (result.state === "cancelled") { this.$("#edit").close(); this.message("Editing was disabled before upload. Nothing was changed by this operation."); return; }
    if (result.state === "confirmed") {
      this.forgetEdit(result.operation_id);
      this.$("#edit").close(); this.message("Saved to Recipe Keeper.");
      if (pending.action === "delete_recipe") { this.recipe = null; this.$("#recipe").hidden = true; }
      const recipeId = this.recipe?.id;
      this.task(async () => { await this.loadWeek(); await this.search(); if (context.account === this.$("#account").value && recipeId && context.kind === "recipe" && context.id === recipeId && pending.action !== "delete_recipe") await this.showRecipe(recipeId); });
    } else { this.$("#edit-message").textContent = result.state === "conflict" ? "The record changed. Close this form and open it again to review the latest version." : "The result is not confirmed yet. Check the saved edit before making another change."; this.$("#edit-status").style.display = "inline-block"; }
  }
}
if (!customElements.get("recipe-keeper-panel")) customElements.define("recipe-keeper-panel", RecipeKeeperPanel);
