/* Self-contained HA panel. Recipe text is always inserted as text, never HTML. */
class RecipeKeeperPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.accounts = [];
    this.items = [];
    this.selected = new Set();
    this.datedIngredients = new Set();
    this.shoppingDetails = {};
    this.quantityLines = new Map();
    this.quantityExplanations = new Map();
    this.combinePreferences = new Map();
    this.combineButtons = new Map();
    this.recipe = null;
    this.recipeResults = [];
    this.pendingEdit = null;
    this.pendingImport = null;
  }
  set hass(value) {
    this._hass = value;
    if (this.isConnected && !this.started) this.start();
    const menu = this.shadowRoot.querySelector("ha-menu-button");
    if (menu) menu.hass = value;
  }
  connectedCallback() {
    if (this._hass && !this.started) this.start();
    else if (this.started) this.renderRecipeResults();
  }
  disconnectedCallback() {
    this.closeMenu();
    this.recipePhotoObserver?.disconnect();
  }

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
  closeMenu(restoreFocus = false) {
    if (!this.activeMenu) return;
    const { trigger, menu, dismissal } = this.activeMenu;
    this.activeMenu = null;
    dismissal.abort();
    trigger.setAttribute("aria-expanded", "false");
    menu.hidden = true;
    if (restoreFocus) trigger.focus();
  }
  bindMenu(anchor, trigger, menu, items) {
    const open = index => {
      this.closeMenu();
      const dismissal = new AbortController();
      this.activeMenu = { anchor, trigger, menu, dismissal };
      this.ownerDocument.addEventListener("pointerdown", event => {
        if (!event.composedPath().includes(anchor)) this.closeMenu();
      }, { capture: true, signal: dismissal.signal });
      trigger.setAttribute("aria-expanded", "true");
      menu.hidden = false;
      items[index].focus();
    };
    trigger.onclick = () => {
      if (this.activeMenu?.anchor === anchor) this.closeMenu(true);
      else open(0);
    };
    trigger.onkeydown = event => {
      if (["ArrowDown", "ArrowUp"].includes(event.key)) {
        event.preventDefault();
        event.stopPropagation();
        open(event.key === "ArrowUp" ? items.length - 1 : 0);
      }
    };
    anchor.onfocusout = event => {
      if (this.activeMenu?.anchor === anchor && !anchor.contains(event.relatedTarget)) this.closeMenu();
    };
    anchor.onkeydown = event => {
      if (this.activeMenu?.anchor !== anchor) return;
      if (event.key === "Tab") {
        this.closeMenu(true);
        return;
      }
      const index = items.indexOf(event.target);
      const targets = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 };
      if (event.key === "Escape" || Object.hasOwn(targets, event.key)) {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Escape") this.closeMenu(true);
        else items[(targets[event.key] + items.length) % items.length].focus();
      }
    };
  }
  start() {
    this.started = true;
    this.shadowRoot.innerHTML = `
      <style>
        :host{display:block;height:100%;overflow:auto;background:var(--primary-background-color,#f6f8fb);color:var(--primary-text-color,#172832);font-family:var(--primary-font-family,sans-serif);font-size:16px}
        *{box-sizing:border-box} header{display:flex;align-items:center;gap:12px;padding:12px 20px;border-bottom:1px solid var(--divider-color,#dae2e5);background:var(--card-background-color,#fff)} h1{font-size:24px;font-weight:550;margin:0;flex:1}main{max-width:1280px;margin:auto;padding:24px}h2{font-size:21px;font-weight:550;margin:0 0 16px}h3{font-size:18px;margin:18px 0 10px}.controls,.row,.toolbar{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.controls{margin-bottom:20px}.controls label{display:grid;gap:5px;font-size:13px}.row>*:first-child{flex:1}.workspace{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(320px,.9fr);gap:32px}.shopping{border-left:1px solid var(--divider-color,#dae2e5);padding-left:28px}input,select,textarea,button{font:inherit}input:not([type=checkbox]),select,textarea{border:1px solid var(--divider-color,#bccbd0);border-radius:5px;background:var(--card-background-color,#fff);color:inherit;padding:9px;max-width:100%}textarea{width:100%;min-height:92px;resize:vertical}button{border:1px solid var(--divider-color,#bccbd0);border-radius:5px;padding:9px 13px;background:var(--card-background-color,#fff);color:inherit;cursor:pointer}button.primary{background:var(--primary-color,#1c626c);color:var(--text-primary-color,#fff);border-color:transparent}button:disabled{opacity:.45;cursor:default}button:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible{outline:3px solid var(--primary-color,#1c626c);outline-offset:2px}.danger{color:var(--error-color,#b23b3b)}.muted{color:var(--secondary-text-color,#526575);font-size:14px}#message{min-height:24px;margin-bottom:16px;white-space:pre-wrap}.error{color:var(--error-color,#b23b3b)}.link{border:0;padding:3px 0;background:none;text-align:left;color:var(--primary-color,#1c626c)}#results{display:grid;gap:5px;margin:12px 0}#recipe{margin-top:24px;border-top:2px solid var(--primary-color,#1c626c);padding-top:20px}.copy{white-space:pre-wrap;line-height:1.65;max-width:72ch}.ingredient{display:flex;align-items:flex-start;gap:12px;padding:11px 0;border-bottom:1px solid var(--divider-color,#dae2e5);cursor:pointer}.ingredient input{margin-top:5px;accent-color:var(--primary-color,#1c626c);width:19px;height:19px;flex:none}.ingredient .text{line-height:1.45}.ingredient .detail{display:block;margin-top:3px;color:var(--secondary-text-color,#526575);font-size:12px}.pantry{color:var(--secondary-text-color,#526575)}#issues{color:var(--warning-color,#9b6a12);font-size:14px;line-height:1.5}.toolbar{margin:16px 0}#partial{margin:12px 0;display:none}#partial input{margin-right:8px}dialog{background:var(--card-background-color,#fff);color:var(--primary-text-color,#172832);border:1px solid var(--divider-color,#dae2e5);border-radius:10px;width:min(680px,95vw);max-height:90vh;padding:24px}dialog::backdrop{background:rgba(0,0,0,.45)}dialog form,#edit-fields{display:grid;gap:14px}dialog label{display:grid;gap:5px;font-size:14px}dialog .buttons{display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap;margin-top:8px}.edit-message{white-space:pre-wrap;font-size:14px}#edit-status{display:none}#search{flex:1;min-width:150px}#todo{width:100%}@media(max-width:800px){main{padding:18px}.workspace{grid-template-columns:1fr;gap:24px}.shopping{padding:24px 0 0;border-left:0;border-top:1px solid var(--divider-color,#dae2e5)}header{padding:10px}h1{font-size:21px}.controls{gap:9px}.controls label{flex:1;min-width:140px}}@media(prefers-reduced-motion:reduce){*{scroll-behavior:auto}}
        .ingredient{flex-wrap:wrap}.ingredient-choice{display:flex;align-items:flex-start;gap:12px;flex:1;min-width:180px;cursor:pointer}.ingredient button{font-size:13px;padding:6px 10px;align-self:center}#pantry{margin:18px 0;padding:12px 0;border-top:1px solid var(--divider-color,#dae2e5);border-bottom:1px solid var(--divider-color,#dae2e5)}#pantry summary{cursor:pointer;font-weight:550}#pantry .pantry-form{align-items:flex-end}#pantry .pantry-form label{display:grid;gap:6px;flex:1;font-size:14px}#staples{list-style:none;padding:0;margin:12px 0 0;max-height:180px;overflow:auto}#staples li{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:5px 0}#staples button{font-size:13px;padding:5px 9px}
        #pantry-form[hidden],#pantry-readonly[hidden]{display:none}#staples span{overflow-wrap:anywhere;min-width:0}#staples button{flex:none}
        .shopping-list-picker label:not(.show-quantities){display:grid;gap:5px}
        .shopping-list-picker .muted{margin-top:5px}
        .shopping-list-picker .muted:not([hidden]){display:block}
        #account-picker{min-width:0;max-width:40%;font-size:13px}
        #account-picker select{width:100%}
        .controls{align-items:flex-end}.controls input,#refresh{height:40px}#freshness{min-height:40px;display:flex;align-items:center}
        .menu-anchor{position:relative;flex:none}
        .overflow-trigger{display:grid;place-items:center;width:44px;height:44px;padding:0;border:0;border-radius:50%;background:transparent}
        .overflow-dots{width:4px;height:4px;border-radius:50%;background:currentColor;box-shadow:0 -6px currentColor,0 6px currentColor}
        .overflow-menu{position:absolute;inset-block-start:calc(100% + 4px);inset-inline-end:0;z-index:2;min-width:180px;padding:6px 0;border:1px solid var(--divider-color,#dae2e5);border-radius:8px;background:var(--card-background-color,#fff);box-shadow:var(--ha-card-box-shadow,0 5px 18px rgba(0,0,0,.24))}
        .overflow-menu button{width:100%;min-height:44px;border:0;border-radius:0;text-align:start;white-space:nowrap}
        .overflow-trigger:not(:disabled):hover,.overflow-trigger[aria-expanded="true"],.overflow-menu button:hover,.overflow-menu button:focus-visible{background:var(--secondary-background-color,#edf1f4)}
        .overflow-menu button:focus-visible{outline-offset:-3px}
        #shopping-settings fieldset{min-width:0;border:1px solid var(--divider-color,#dae2e5);padding:12px}
        #shopping-settings label.toggle{display:flex;align-items:center}
        #products{display:grid;gap:12px}#products summary{cursor:pointer;padding:6px 0}
        .product-actions{display:flex;justify-content:flex-end}
        .remove-product{background:var(--error-color,#b23b3b);color:var(--text-primary-color,#fff);border-color:transparent}
        .product-tools{display:flex;align-items:end;flex-wrap:wrap;gap:12px}
        .product-tools label:first-of-type{flex:1;min-width:min(200px,100%)}
        #shopping-settings-status{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
        #shopping-settings-status:empty{display:none}
        #shopping-settings-status.error{border-inline-start:3px solid currentColor;padding-inline-start:10px}
        #shopping-settings [aria-invalid="true"]{border-color:var(--error-color,#b23b3b)}
        .ingredient .unit-warning{flex:none;align-self:flex-start;width:36px;height:44px;padding:0;border:0;background:transparent;color:var(--warning-color,#9b6a12);font-size:18px}
        .ingredient .unit-warning-note{color:var(--warning-color,#9b6a12)}
        .ingredient .unit-warning-note[hidden]{display:none}
        .meal-plan-area{min-width:0}
        #meals{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(152px,1fr);gap:8px;overflow-x:auto;overscroll-behavior-inline:contain;padding:2px 2px 10px}
        #meals:focus-visible{outline:2px solid var(--primary-color,#1c626c);outline-offset:-2px}
        .meal-day{min-width:0;padding:10px 12px;border:1px solid var(--divider-color,#dae2e5);border-radius:8px;background:var(--card-background-color,#fff)}
        .meal-day h3{font-size:15px;margin:0 0 3px}
        .meal-day time,.meal-type,.empty-meal-day{font-size:13px;color:var(--secondary-text-color,#526575)}
        .meal{display:grid;justify-items:start;gap:3px;margin-top:10px;padding-top:10px;border-top:1px solid var(--divider-color,#dae2e5);overflow-wrap:anywhere}
        .meal .link{max-width:100%;overflow-wrap:anywhere}
        .meal-edit{font-size:13px;padding:4px 8px}
        .empty-meal-day{margin:10px 0 0}
        .recipe-heading{margin-top:28px;justify-content:space-between}
        .recipe-heading h2{margin:0}
        .recipe-view-picker{display:inline-flex;align-items:center;gap:2px;padding:2px;border:1px solid var(--divider-color,#dae2e5);border-radius:8px}
        .recipe-view-picker label{position:relative;cursor:pointer}
        .recipe-view-picker input{position:absolute;width:1px;height:1px;opacity:0}
        .recipe-view-picker ha-icon{display:grid;place-items:center;width:44px;height:44px;border-radius:5px;--mdc-icon-size:22px}
        .recipe-view-picker input:checked + ha-icon{background:var(--secondary-background-color,#edf1f4);color:var(--primary-color,#1c626c);box-shadow:inset 0 -2px currentColor}
        .recipe-view-picker label:hover ha-icon{background:var(--secondary-background-color,#edf1f4)}
        .recipe-view-picker input:focus-visible + ha-icon{outline:2px solid var(--primary-color,#1c626c);outline-offset:-2px}
        #results[data-view="small"] .recipe-result{display:flex;align-items:center;gap:10px;min-width:0}
        #results[data-view="large"]{grid-template-columns:repeat(auto-fit,minmax(min(145px,100%),1fr));gap:12px}
        #results[data-view="large"] .recipe-result{display:grid;align-content:start;gap:8px;min-width:0}
        .recipe-photo{display:grid;place-items:center;overflow:hidden;background:var(--secondary-background-color,#edf1f4);border-radius:6px}
        .recipe-photo ha-icon{color:var(--secondary-text-color,#526575)}
        .recipe-photo img{width:100%;height:100%;object-fit:cover;min-height:0;min-width:0}
        #results[data-view="small"] .recipe-photo{width:52px;height:44px;flex:none}
        #results[data-view="large"] .recipe-photo{width:100%;aspect-ratio:4/3}
        #results .recipe-result span{overflow-wrap:anywhere}
        .quantity-explanation{flex:0 0 100%;padding-inline-start:36px;font-size:13px;color:var(--secondary-text-color,#526575)}
        .quantity-explanation summary{cursor:pointer;color:var(--primary-color,#1c626c)}
        .quantity-explanation p{margin:6px 0 0;overflow-wrap:anywhere}
        .ingredient-name{display:block;font-weight:600;overflow-wrap:anywhere}
        .ingredient .shopping-quantity{display:block;margin-top:6px;overflow-wrap:anywhere}
        .ingredient .shopping-quantity[hidden]{display:none}
        .ingredient .recipe-line{display:block;margin-top:4px;overflow-wrap:anywhere}
        .show-quantities{display:flex;align-items:center;gap:6px;margin-top:12px}
        .ingredient .overflow-trigger{padding:0}.ingredient .overflow-menu button{padding:8px 14px}
        .overflow-menu [aria-checked="true"]::after{content:"✓";margin-inline-start:12px}
        header{flex-wrap:wrap;gap:8px}
        #message:empty,#import-result:empty{display:none}
        #recipe-title,.copy,.ingredient .text,.shopping{min-width:0;overflow-wrap:anywhere}
        .ingredient .ingredient-source{order:1;flex:0 0 calc(100% - 36px);margin-inline-start:36px;padding:0;overflow-wrap:anywhere}
        .quantity-explanation{order:2}
        .ingredient .shopping-quantity{white-space:pre-line}
        .ingredient .unit-warning,.ingredient .unit-warning-note{color:var(--primary-color,#1c626c)}
        #import-result.error{color:var(--error-color,#b23b3b);border-inline-start:3px solid currentColor;padding:8px 12px}
        @media(max-width:570px){header h1{flex-basis:65%}#panel-menu-anchor{margin-inline-start:auto}.ingredient-choice{min-width:130px}}
      </style>
      <header><ha-menu-button></ha-menu-button><h1>Recipe Keeper</h1>
        <label id="account-picker" hidden>Account<select id="account"></select></label>
        <button id="refresh" type="button" title="Refresh meal plan">Refresh</button>
        <button id="open-skylight" class="primary" type="button" hidden>Sync to Skylight</button>
        <div id="panel-menu-anchor" class="menu-anchor">
          <button id="panel-menu-trigger" class="overflow-trigger" type="button" aria-label="Recipe Keeper menu" aria-haspopup="menu" aria-expanded="false" aria-controls="panel-menu" disabled><span class="overflow-dots" aria-hidden="true"></span></button>
          <div id="panel-menu" class="overflow-menu" role="menu" aria-labelledby="panel-menu-trigger" hidden>
            <button id="open-shopping-settings" type="button" role="menuitem" tabindex="-1">Shopping settings</button>
          </div>
        </div>
      </header>
      <main><div id="message" role="status" aria-live="polite"></div><div id="saved-edits"></div>
        <div class="workspace"><section class="meal-plan-area" aria-label="Meals and recipes">
          <div class="controls"><label>From<input id="start" type="date"></label><label>Through<input id="end" type="date"></label><span id="freshness" class="muted"></span></div>
        <div class="row"><h2 id="meal-plan-heading">Meal plan</h2><button id="new-meal" hidden>Plan meal</button></div><div id="meals" role="region" aria-labelledby="meal-plan-heading" tabindex="0"></div>
          <div class="row recipe-heading"><h2>Your recipes</h2>
            <div id="recipe-view" class="recipe-view-picker" role="radiogroup" aria-label="Recipe view">
              <label title="Small thumbnails"><input type="radio" name="recipe-view" value="small" aria-label="Small thumbnails"><ha-icon icon="mdi:view-list-outline" aria-hidden="true"></ha-icon></label>
              <label title="Large thumbnails"><input type="radio" name="recipe-view" value="large" aria-label="Large thumbnails"><ha-icon icon="mdi:view-grid-outline" aria-hidden="true"></ha-icon></label>
              <label title="Text only"><input type="radio" name="recipe-view" value="text" aria-label="Text only" checked><ha-icon icon="mdi:format-align-left" aria-hidden="true"></ha-icon></label>
            </div>
          </div><form id="search-form" class="row"><input id="search" type="search" placeholder="Search recipes or ingredients" aria-label="Search recipes"><button type="submit">Search</button><button id="new-recipe" type="button" hidden>New recipe</button></form><div id="results"></div>
        </section><section class="shopping" aria-label="Shopping ingredients"><h2>Choose what to buy</h2>
          <div class="shopping-list-picker">
            <label>Shopping list<select id="todo"></select></label>
            <span id="todo-save-note" class="muted" hidden>Your selection is saved for this account.</span>
            <label class="show-quantities"><input id="show-quantities" type="checkbox" checked> Show shopping quantities</label>
          </div>
          <p class="muted">Pantry staples stay unchecked. Include or leave out any ingredient for this shop.</p><details id="pantry"><summary>Pantry staples <span id="pantry-count" class="muted"></span></summary><p class="muted">Save ingredients you usually have, such as olive oil or salt.</p><form id="pantry-form" class="toolbar pantry-form"><label>Ingredient name<input id="staple-name" type="text" maxlength="100" placeholder="e.g. olive oil" required></label><button id="add-staple" type="submit">Add staple</button></form><p id="pantry-readonly" class="muted" hidden>An administrator can change pantry staples.</p><ul id="staples" aria-label="Saved pantry staples"></ul></details><div id="issues"></div><label id="partial"><input type="checkbox" id="acknowledge">I reviewed the skipped meals; import the available ingredients.</label><div class="toolbar"><label>Sort by <select id="ingredient-sort"><option value="recipe">Recipe order</option><option value="alphabetical">Ingredient name (A–Z)</option></select></label><label><input id="hide-staples" type="checkbox"> Hide pantry staples</label><button id="select-all">Select all</button><span id="selection-count" class="muted"></span></div><div class="toolbar"><button class="primary" id="import">Add to shopping list</button><button id="unselect-all" type="button">Unselect all</button></div>
          <p id="import-result" class="muted" role="status"></p>
          <p id="shopping-quantity-status" class="muted" role="status" hidden></p><div id="ingredients"></div></section></div>
      </main>
      <dialog id="recipe-dialog" aria-labelledby="recipe-title">
        <div class="row"><h2 id="recipe-title"></h2><button id="close-recipe" type="button">Close</button></div>
        <div id="recipe"></div>
      </dialog>
      <dialog id="skylight-sync" aria-labelledby="skylight-title">
        <h2 id="skylight-title">Publish to Skylight Dinner</h2>
        <p id="skylight-range" class="muted"></p><label>Skylight frame<select id="skylight-frame"></select></label>
        <label class="show-quantities"><input type="checkbox" id="retry-skylight"> Retry only missing recipes</label>
        <p class="muted">Use recovery only after checking that the previously attempted recipes are absent from the Skylight cookbook.</p>
        <div class="buttons">
          <button id="close-skylight" type="button">Close</button>
          <button id="preview-skylight" type="button">Preview</button>
          <button id="publish-skylight" class="primary" type="button" disabled>Publish meals</button>
        </div>
        <p id="skylight-status" role="status"></p>
        <ul id="skylight-rows"></ul>
      </dialog>
      <dialog id="shopping-settings" aria-labelledby="shopping-settings-title">
        <form id="shopping-settings-form">
          <h2 id="shopping-settings-title">Shopping settings</h2>
          <div class="buttons"><button id="close-shopping-settings" type="button">Close</button><button id="save-shopping-settings" class="primary" type="submit">Save settings</button></div>
          <p id="shopping-settings-status" role="status" tabindex="-1"></p>
          <div id="shopping-toggles"></div>
          <h3>Store sizes and ingredient aliases</h3>
          <div id="store-presets">
            <div class="toolbar"><label>Store catalog<select id="store-catalog"></select></label><button id="load-store" type="button">Load catalog</button></div>
            <p class="muted">Loading a catalog replaces the ingredient groups shown below. Save settings to use them for this account.</p>
          </div>
          <p class="muted">Add alternate names for the same item. Set a package size to suggest how many to buy.</p>
          <div class="product-tools">
            <label>Find a store size or alias<input id="product-search" type="search" autocomplete="off"></label>
            <label>Sort by<select id="product-sort">
              <option value="name-asc">Name (A–Z)</option>
              <option value="name-desc">Name (Z–A)</option>
            </select></label>
            <button id="add-product" type="button">Add ingredient group</button>
          </div>
          <div id="products"></div>
        </form>
      </dialog>
      <dialog id="edit"><form id="edit-form"><h2 id="edit-title"></h2><div class="buttons"><button type="button" id="delete" class="danger">Delete</button><button type="button" id="cancel">Close</button><button type="button" id="edit-status">Check saved edit</button><button type="submit" class="primary" id="save">Save changes</button></div><div id="edit-message" class="edit-message" role="status"></div><div id="edit-fields"></div></form></dialog>`;
    this.$("ha-menu-button").hass = this._hass;
    const start = this.today();
    this.$("#start").value = start;
    const end = new Date(`${start}T12:00:00`); end.setDate(end.getDate() + 6);
    this.$("#end").value = `${end.getFullYear()}-${String(end.getMonth()+1).padStart(2,"0")}-${String(end.getDate()).padStart(2,"0")}`;
    this.$("#close-recipe").onclick = () => this.$("#recipe-dialog").close();
    this.$("#refresh").onclick = () => this.task(() => this.loadWeek(true));
    this.$("#account").onchange = () => { this.editorSequence = (this.editorSequence || 0) + 1; this.$("#edit").close(); this.recipe = null; this.recipeResults = []; this.renderRecipeResults(); this.$("#recipe-dialog").close(); this.items = []; this.shoppingDetails = {}; this.selected.clear(); this.datedIngredients.clear(); this.combinePreferences.clear(); this.previewContext = null; this.renderIngredients(); this.$("#staple-name").value = ""; this.renderPantry(); this.task(async () => { await this.loadWeek(); await this.search(); }); };
    this.$("#pantry-form").onsubmit = event => { event.preventDefault(); this.task(() => this.savePantry()); };
    this.$("#recipe-view").onchange = () => this.renderRecipeResults();
    this.$("#search-form").onsubmit = event => { event.preventDefault(); this.task(() => this.search()); };
    this.$("#show-quantities").onchange = () => this.refreshIngredientQuantities();
    this.$("#ingredient-sort").onchange = () => this.renderIngredients();
    this.$("#hide-staples").onchange = () => this.changeIngredientSelection();
    this.$("#select-all").onclick = () => {
      this.selected = new Set(this.visibleIngredients().map(item => item.key));
      this.changeIngredientSelection();
    };
    this.$("#unselect-all").onclick = () => {
      this.selected.clear();
      this.changeIngredientSelection();
    };
    this.$("#todo-save-note").hidden = !this._hass.user?.is_admin;
    this.$("#todo").onchange = () => this.task(() => this.saveShoppingList());
    this.$("#import").onclick = () => this.submitShoppingList();
    const shoppingSettings = this.$("#open-shopping-settings");
    this.bindMenu(this.$("#panel-menu-anchor"), this.$("#panel-menu-trigger"), this.$("#panel-menu"), [shoppingSettings]);
    shoppingSettings.onclick = () => {
      this.closeMenu(true);
      this.task(() => this.openShoppingSettings());
    };
    this.$("#close-shopping-settings").onclick = () => this.$("#shopping-settings").close();
    this.$("#add-product").onclick = () => {
      this.$("#product-search").value = "";
      const card = this.addProduct({}, true);
      this.filterProducts();
      card.querySelector('[name="name"]').focus();
    };
    this.$("#load-store").onclick = () => this.loadStoreCatalog();
    this.$("#product-sort").onchange = () => this.sortProducts();
    this.$("#product-search").oninput = () => this.filterProducts();
    this.$("#shopping-settings-form").addEventListener("invalid", event => {
      const card = event.target.closest("details[data-product]");
      if (!card) return;
      if (card.hidden) {
        this.$("#product-search").value = "";
        this.filterProducts();
      }
      card.open = true;
      const name = card.querySelector('[name="name"]').value.trim() || "New ingredient group";
      this.setShoppingSettingsStatus(`${name} · ${event.target.validationMessage}`, true, false);
    }, true);
    this.$("#shopping-settings-form").onsubmit = event => {
      event.preventDefault();
      this.saveShoppingSettings();
    };
    this.$("#open-skylight").onclick = () => this.task(() => this.openSkylight());
    this.$("#skylight-sync").oncancel = event => {
      if (this.skylightBusy) event.preventDefault();
    };
    this.$("#close-skylight").onclick = () => this.$("#skylight-sync").close();
    this.$("#retry-skylight").onchange = () => this.previewSkylight();
    this.$("#skylight-frame").onchange = () => {
      this.$("#retry-skylight").checked = false;
      this.previewSkylight();
    };
    this.$("#preview-skylight").onclick = () => this.previewSkylight();
    this.$("#publish-skylight").onclick = () => this.previewSkylight(true);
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
      this.$("#account-picker").hidden = this.accounts.length < 2;
      this.$("#panel-menu-trigger").disabled = !this.accounts.length;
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
    this.quantityPlan = this.pendingQuantityPlan = null;
    const listSave = this.savingList ? null : this.listSave;
    let accounts;
    if (force) { accounts = (await this.action("get_accounts", {}, false)).accounts; await this.action("refresh", { config_entry_id: accountId }); }
    const [plan, preview] = await Promise.all([this.action("get_meal_plan", { ...dates, config_entry_id: accountId }), this.action("preview_ingredients", { ...dates, config_entry_id: accountId, include_shopping_details: true })]);
    if (accountId !== this.$("#account").value || sequence !== this.weekSequence) return;
    if (accounts && listSave === this.listSave && !this.savingList) this.accounts = accounts;
    const account = this.accounts.find(item => item.config_entry_id === accountId);
    const settings = account?.shopping_settings;
    this.shoppingSettings = settings;
    if (this.shoppingSettingsAccount !== accountId) {
      this.$("#hide-staples").checked = settings?.hide_staples ?? false;
      this.shoppingSettingsAccount = accountId;
    }
    const context = JSON.stringify([accountId, dates]);
    const preserve = preserveChoices && context === this.previewContext;
    const previousItems = new Map(this.items.map(item => [item.key, item]));
    const previousSelected = this.selected;
    const todo = this.$("#todo").value;
    const acknowledged = this.$("#acknowledge").checked;
    this.$("#new-meal").hidden = this.$("#new-recipe").hidden = !this.canEdit();
    this.$("#open-skylight").hidden = !this._hass.user?.is_admin || !account?.show_skylight;
    if (!preserve && !this.importInFlight) this.importStatus(
      !this._hass.user?.is_admin ? "An administrator can add ingredients to a shopping list." :
      preview.stale ? "Refresh Recipe Keeper before adding ingredients." : ""
    );
    this.$("#freshness").textContent = preview.stale ? "Cached data. Reconnect before importing." : "Synced with Recipe Keeper";
    this.renderMealPlan(plan.items, dates, context !== this.previewContext);
    if (context !== this.previewContext) {
      this.datedIngredients.clear();
      this.combinePreferences.clear();
    }
    this.previewContext = context;
    this.items = preview.items;
    this.shoppingDetails = preview.shopping_details || {};
    this.datedIngredients = new Set(this.items.filter(item => this.datedIngredients.has(item.key)).map(item => item.key));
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
    if (account?.todo_entity && this._hass.states[account.todo_entity]) this.$("#todo").value = account.todo_entity;
    if (preserve && this._hass.states[todo]) this.$("#todo").value = todo;
    if (this.savingList?.accountId === accountId && this._hass.states[this.savingList.todoEntity]) {
      this.$("#todo").value = this.savingList.todoEntity;
    }
    this.shoppingStale = preview.stale;
    this.updateImportButton();
    this.pendingImport = null;
    this.refreshIngredientQuantities();
    this.renderSavedEdits();
    this.renderPantry();
    this.message("");
  }
  async openSkylight() {
    const dialog = this.$("#skylight-sync");
    if (dialog.open || this.skylightBusy || !this.$("#account").value) return;
    const select = this.$("#skylight-frame");
    const { start_date, end_date } = this.dates();
    if (this.previewContext !== JSON.stringify([this.$("#account").value, this.dates()])) {
      this.message("Refresh the meal plan to sync the selected dates.", true);
      return;
    }
    this.$("#skylight-range").textContent = start_date + " through " + end_date;
    const { frames } = await this.action("get_skylight_frames", {}, false);
    if (dialog.open) return;
    select.replaceChildren();
    for (const frame of frames) {
      const option = this.node("option", frame.name);
      option.value = frame.id;
      select.append(option);
    }
    this.$("#retry-skylight").checked = false;
    dialog.showModal();
    await this.previewSkylight();
  }
  async previewSkylight(publish = false) {
    if (this.skylightBusy) return;
    const select = this.$("#skylight-frame");
    const status = this.$("#skylight-status");
    const list = this.$("#skylight-rows");
    const apply = this.$("#publish-skylight");
    const preview = this.$("#preview-skylight");
    const account = this.$("#account").value;
    const body = { config_entry_id: account, ...this.dates(), skylight_entry_id: select.value };
    const retry = this.$("#retry-skylight");
    if (retry.checked) body.retry_missing = true;
    apply.textContent = retry.checked ? "Retry missing recipes" : "Publish meals";
    const context = JSON.stringify(body);
    status.classList.toggle("error", false);
    const previous = this.skylightPreview;
    this.skylightPreview = null;
    apply.disabled = true;
    if (!select.value) {
      preview.disabled = true;
      list.replaceChildren();
      status.textContent = "Set up a compatible Skylight integration in Home Assistant first.";
      return;
    }
    if (publish && previous?.context !== context) {
      status.textContent = "Choose Preview to review the current dates and frame.";
      return;
    }
    this.skylightBusy = retry.disabled = select.disabled = preview.disabled = true;
    this.$("#close-skylight").disabled = true;
    list.replaceChildren();
    status.textContent = publish ? "Publishing meals…" : "Comparing meal plans…";
    try {
      if (publish) {
        const result = await this.action("publish_skylight_meals", { ...body, revision: previous.revision });
        status.classList.toggle("error", !!(result.uncertain || result.stopped || result.detail));
        status.textContent = result.uncertain || result.detail
          ? `${result.added} scheduled. Publishing stopped at “${result.uncertain}” (${result.date || "Dinner"}). ${result.detail || ""} Check Skylight and preview again. Later meals were not attempted.`
          : result.stopped ? `${result.added} scheduled before publishing stopped.`
          : `${result.added} scheduled in Skylight.`;
      } else {
        const result = await this.action("preview_skylight_sync", body);
        const count = result.rows.filter(row => row.status === "publish").length;
        this.skylightPreview = { context, revision: result.revision };
        apply.disabled = !count;
        status.textContent = result.rows.length
          ? `${count} ready for Dinner · ${result.rows.filter(row => row.status === "scheduled").length} already scheduled · ${result.rows.filter(row => row.status === "review").length} need review.`
          : "No meals to publish in this date range.";
        if (retry.checked) status.textContent = count
          ? `${count} dinners ready to retry. Confirm these recipes are missing before continuing.`
          : "No missing recipes are eligible for recovery.";
        for (const row of result.rows) {
          if (row.status === "skipped") continue;
          const item = this.node("li");
          item.append(this.node("strong", `${row.date} · ${row.title}`), this.node("div", row.message, "muted"));
          list.append(item);
        }
      }
    } catch (error) {
      status.classList.toggle("error", true);
      status.textContent = error.message || "Could not check Skylight. Check Settings → System → Logs for recipe_keeper.";
    } finally {
      this.skylightBusy = retry.disabled = select.disabled = preview.disabled = false;
      this.$("#close-skylight").disabled = false;
    }
  }
  renderMealPlan(meals, dates, resetScroll) {
    const panel = this.$("#meals");
    const scrollLeft = resetScroll ? 0 : panel.scrollLeft;
    const byDate = new Map();
    for (const meal of meals) {
      if (!byDate.has(meal.date)) byDate.set(meal.date, []);
      byDate.get(meal.date).push(meal);
    }
    const weekday = new Intl.DateTimeFormat(undefined, { weekday: "long", timeZone: "UTC" });
    const dateLabel = new Intl.DateTimeFormat(undefined, {
      month: "short", day: "numeric", timeZone: "UTC",
    });
    const days = [];
    const end = new Date(dates.end_date);
    const editable = this.canEdit();
    for (const date = new Date(dates.start_date); date <= end; date.setUTCDate(date.getUTCDate() + 1)) {
      const key = date.toISOString().slice(0, 10);
      const day = this.node("section", undefined, "meal-day");
      const time = this.node("time", dateLabel.format(date));
      time.dateTime = key;
      day.append(this.node("h3", weekday.format(date)), time);
      const planned = byDate.get(key) || [];
      for (const meal of planned) {
        const row = this.node("div", undefined, "meal");
        if (meal.meal_type) row.append(this.node("span", meal.meal_type, "meal-type"));
        const title = this.node(meal.recipe ? "button" : "span", meal.title, meal.recipe ? "link" : "");
        if (meal.recipe) {
          title.type = "button";
          title.onclick = () => this.task(() => this.showRecipe(meal.recipe.id));
        }
        row.append(title);
        if (editable) {
          const edit = this.node("button", "Edit meal", "meal-edit");
          edit.type = "button";
          edit.setAttribute("aria-label", `Edit meal: ${meal.title}`);
          edit.onclick = () => this.task(() => this.edit("meal", meal.id));
          row.append(edit);
        }
        day.append(row);
      }
      if (!planned.length) day.append(this.node("p", "No meals planned", "empty-meal-day"));
      days.push(day);
    }
    panel.replaceChildren(...days);
    panel.scrollLeft = scrollLeft;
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
    const list = this.$("#ingredients");
    if (this.activeMenu && list.contains(this.activeMenu.anchor)) this.closeMenu();
    list.replaceChildren();
    this.quantityLines.clear();
    this.quantityExplanations.clear();
    this.combineButtons.clear();
    let items = this.visibleIngredients();
    if (this.$("#ingredient-sort").value === "alphabetical") {
      const name = item => this.shoppingDetails[item.key]?.name || item.text;
      items = [...items].sort((a, b) => name(a).localeCompare(name(b), undefined, { sensitivity: "base" }));
    }
    for (const item of items) {
      const row = this.node("div", undefined, `ingredient${item.pantry_match ? " pantry" : ""}`);
      const label = this.node("label", undefined, "ingredient-choice");
      const checkbox = this.node("input");
      checkbox.type = "checkbox";
      checkbox.checked = this.selected.has(item.key);
      checkbox.disabled = !!this.importInFlight;
      checkbox.onchange = () => {
        if (checkbox.checked) this.selected.add(item.key);
        else this.selected.delete(item.key);
        this.changeIngredientSelection(false);
      };
      const ingredient = this.shoppingDetails[item.key];
      const name = ingredient?.name || item.text;
      const copy = this.node("span", undefined, "text");
      copy.append(this.node("span", name, "ingredient-name"));
      const quantity = this.node("span", undefined, "shopping-quantity");
      this.quantityLines.set(item, quantity);
      copy.append(quantity);
      if (name !== item.text) copy.append(this.node("span", item.text, "recipe-line muted"));
      const detail = this.node("span", undefined, "detail");
      const updateDetail = () => {
        detail.textContent = [
          !item.recipe_id && item.recipe_title,
          item.pantry_match && `Pantry: ${item.pantry_match}`,
          this.datedIngredients.has(item.key) && `Include meal date: ${item.date}`,
        ].filter(Boolean).join(" · ");
      };
      updateDetail();
      copy.append(detail);
      label.append(checkbox, copy);
      row.append(label);
      if (item.recipe_id && item.recipe_title) {
        const source = this.node("button", item.recipe_title, "link ingredient-source");
        source.type = "button";
        source.onclick = () => this.task(() => this.showRecipe(item.recipe_id));
        row.append(source);
      }
      if (ingredient?.quantity?.unit_mismatch || ingredient?.quantity?.review || (ingredient?.mapping === null && this.shoppingSettings?.enabled)) {
        const message = "No supermarket sizing available for this ingredient. The shopping list uses the recipe amount.";
        const note = this.node("span", message, "detail unit-warning-note");
        note.hidden = true;
        copy.append(note);
        const warning = this.node("button", "ⓘ", "unit-warning");
        warning.type = "button";
        warning.title = message;
        warning.setAttribute("aria-label", message);
        warning.setAttribute("aria-expanded", "false");
        warning.onclick = () => {
          note.hidden = !note.hidden;
          warning.setAttribute("aria-expanded", String(!note.hidden));
        };
        row.append(warning);
      }
      const why = this.node("details", undefined, "quantity-explanation");
      why.hidden = true;
      why.append(this.node("summary", "Why this amount?"), this.node("p"));
      this.quantityExplanations.set(item, why);
      const options = this.ingredientMenu(item, updateDetail);
      if (options) row.append(options);
      row.append(why);
      list.append(row);
    }
    if (this.items.length && !this.visibleIngredients().length) list.append(this.node("p", "All ingredients are pantry staples. Uncheck Hide pantry staples to show them.", "muted"));
    if (!this.items.length) list.append(this.node("p", "Plan a meal with a matched recipe to preview its ingredients.", "muted"));
    this.selectionCount();
    this.renderIngredientQuantities();
  }
  ingredientMenu(item, updateDetail) {
    const items = [];
    const option = (text, action, role = "menuitem") => {
      const button = this.node("button", text);
      button.type = "button";
      button.tabIndex = -1;
      button.setAttribute("role", role);
      button.onclick = () => { this.closeMenu(true); action(); };
      items.push(button);
      return button;
    };
    const ingredient = this.shoppingDetails[item.key];
    if (ingredient?.combine_group) {
      const group = JSON.stringify(ingredient.combine_group);
      const combine = option("Group with like ingredients", () => {
        const checked = !this.combineEnabled(group);
        this.combinePreferences.set(group, checked);
        for (const button of this.combineButtons.get(group)) {
          button.setAttribute("aria-checked", String(checked));
        }
        this.refreshIngredientQuantities();
      }, "menuitemcheckbox");
      combine.setAttribute("aria-checked", String(this.combineEnabled(group)));
      if (!this.combineButtons.has(group)) this.combineButtons.set(group, []);
      this.combineButtons.get(group).push(combine);
    }
    if (item.date) {
      const dateOption = option("Include meal date for entry", () => {
        if (this.datedIngredients.has(item.key)) this.datedIngredients.delete(item.key);
        else this.datedIngredients.add(item.key);
        dateOption.setAttribute("aria-checked", String(this.datedIngredients.has(item.key)));
        updateDetail();
        this.renderIngredientQuantities();
      }, "menuitemcheckbox");
      dateOption.setAttribute("aria-checked", String(this.datedIngredients.has(item.key)));
    }
    if (this._hass.user?.is_admin && !item.pantry_match && !this.pantryBusy) {
      option("Add pantry staple", () => this.prepareStaple(item));
    }
    if (ingredient?.mapping || (ingredient && this._hass.user?.is_admin)) {
      option(ingredient.mapping ? "View store mapping" : "Create store mapping",
        () => this.task(() => this.openShoppingSettings(ingredient)));
    }
    if (!items.length) return null;
    const anchor = this.node("div", undefined, "menu-anchor");
    const trigger = this.node("button", undefined, "overflow-trigger");
    trigger.type = "button";
    trigger.disabled = !!this.importInFlight;
    trigger.setAttribute("aria-label", `Options for ${item.text}`);
    trigger.setAttribute("aria-haspopup", "menu");
    trigger.setAttribute("aria-expanded", "false");
    const dots = this.node("span", undefined, "overflow-dots");
    dots.setAttribute("aria-hidden", "true");
    trigger.append(dots);
    const menu = this.node("div", undefined, "overflow-menu");
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", `Options for ${item.text}`);
    menu.hidden = true;
    menu.append(...items);
    anchor.append(trigger, menu);
    this.bindMenu(anchor, trigger, menu, items);
    return anchor;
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
    this.recipeResults = result.items;
    this.renderRecipeResults();
  }
  renderRecipeResults() {
    this.recipePhotoObserver?.disconnect();
    const results = this.$("#results");
    const view = this.$("#recipe-view input:checked").value;
    const account = this.$("#account").value;
    results.dataset.view = view;
    results.replaceChildren();
    if (!this.recipeResults.length) {
      results.append(this.node("p", "No matching recipes.", "muted"));
      return;
    }
    const photoIds = new Map();
    if (view !== "text") {
      this.recipePhotoObserver = new IntersectionObserver((entries, observer) => {
        for (const { isIntersecting, target } of entries) {
          if (!isIntersecting) continue;
          observer.unobserve(target);
          this.loadRecipePhoto(target, account, photoIds.get(target));
        }
      });
    }
    for (const recipe of this.recipeResults) {
      const button = this.node("button", undefined, "link recipe-result");
      button.type = "button";
      button.onclick = () => this.task(() => this.showRecipe(recipe.id));
      if (view !== "text") {
        const thumbnail = this.node("span", undefined, "recipe-photo");
        thumbnail.setAttribute("aria-hidden", "true");
        const placeholder = this.node("ha-icon");
        placeholder.setAttribute("icon", "mdi:book-open-page-variant");
        thumbnail.append(placeholder);
        button.append(thumbnail);
        photoIds.set(thumbnail, recipe.id);
        this.recipePhotoObserver.observe(thumbnail);
      }
      button.append(this.node("span", recipe.title));
      results.append(button);
    }
  }
  async loadRecipePhoto(thumbnail, account, recipeId) {
    try {
      const { photo } = await this.action("get_recipe_photo", {
        config_entry_id: account, recipe_id: recipeId,
      });
      if (!thumbnail.isConnected || !["image/jpeg", "image/png"].includes(photo?.media_type)) return;
      const image = this.node("img");
      image.alt = "";
      image.decoding = "async";
      image.onload = () => thumbnail.replaceChildren(image);
      image.src = `data:${photo.media_type};base64,${photo.data}`;
    } catch {
      // Keep the placeholder when a photo is unavailable.
    }
  }
  async showRecipe(id) {
    const account = this.$("#account").value; const sequence = this.recipeSequence = (this.recipeSequence || 0) + 1;
    const { recipe } = await this.action("get_recipe", { config_entry_id: account, recipe_id: id });
    if (account !== this.$("#account").value || sequence !== this.recipeSequence) return;
    this.recipe = recipe;
    const container = this.$("#recipe");
    container.replaceChildren();
    this.$("#recipe-title").textContent = recipe.title;
    const dialog = this.$("#recipe-dialog");
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
    if (this.canEdit()) {
      const controls = this.node("div", undefined, "toolbar"); const plan = this.node("button", "Plan this recipe"); plan.onclick = () => this.task(() => this.edit("meal", null, { title: recipe.title }));
      const edit = this.node("button", "Edit recipe"); edit.onclick = () => this.task(() => this.edit("recipe", recipe.id)); controls.append(plan, edit); container.append(controls);
    }
    if (recipe.serving_size) container.append(this.node("p", recipe.serving_size, "muted"));
    for (const [label, value] of [["Ingredients", recipe.ingredients], ["Directions", recipe.directions], ["Notes", recipe.notes], ["Source", recipe.source]]) {
      if (value) container.append(this.node("h3", label), this.node("div", value, "copy"));
    }
  }
  async openShoppingSettings(ingredient = null) {
    const account = this.$("#account").value;
    if (!account) return;
    const settings = await this.action("get_shopping_settings", { config_entry_id: account });
    if (account !== this.$("#account").value) return;
    this.settingsAccount = account;
    this.catalogVersion = settings.catalog_version;
    this.showSources = settings.show_sources;
    const admin = this._hass.user?.is_admin;
    const toggles = this.$("#shopping-toggles");
    toggles.replaceChildren();
    const labels = {
      enabled: "Use formatted shopping quantities when adding",
      combine: "Combine matching ingredients",
      suggest_packages: "Use store package counts when adding",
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
    const stores = Object.entries(settings.store_catalogs || {});
    const storeSelect = this.$("#store-catalog");
    storeSelect.replaceChildren();
    for (const [id, name] of stores) {
      const option = this.node("option", name);
      option.value = id;
      storeSelect.append(option);
    }
    this.$("#store-presets").hidden = !admin || !stores.length;
    this.renderStoreProducts(settings.products);
    this.$("#add-product").hidden = this.$("#save-shopping-settings").hidden = !admin;
    this.setShoppingSettingsStatus(admin ? "" : "An administrator can change these settings.");
    if (!this.$("#shopping-settings").open) this.$("#shopping-settings").showModal();
    if (ingredient) {
      const card = ingredient.mapping
        ? [...this.$("#products").children].find(card => card.querySelector('[name="name"]').value === ingredient.mapping)
        : this.addProduct({ name: ingredient.name }, true);
      if (card) {
        card.open = true;
        card.querySelector(ingredient.mapping ? "summary" : '[name="name"]').focus();
      }
    }
  }
  renderStoreProducts(products) {
    this.$("#product-search").value = "";
    this.$("#products").replaceChildren();
    for (const product of products) this.addProduct(product);
    this.sortProducts();
  }
  sortProducts() {
    const list = this.$("#products");
    const direction = this.$("#product-sort").value === "name-desc" ? -1 : 1;
    const cards = [...list.children];
    const name = card => card.querySelector('[name="name"]').value.trim();
    cards.sort((a, b) => {
      const first = name(a), second = name(b);
      if (!first || !second) return Number(!!first) - Number(!!second);
      return direction * first.localeCompare(second, undefined, { sensitivity: "base", numeric: true });
    });
    list.append(...cards);
  }
  setShoppingSettingsStatus(message, error = false, focus = error) {
    const status = this.$("#shopping-settings-status");
    status.classList.toggle("error", error);
    status.textContent = message;
    if (focus) status.focus();
  }
  async loadStoreCatalog() {
    const account = this.settingsAccount;
    const dialog = this.$("#shopping-settings");
    const store = this.$("#store-catalog").value;
    const button = this.$("#load-store");
    const save = this.$("#save-shopping-settings");
    if (!store || button.disabled || save.disabled) return;
    button.disabled = save.disabled = true;
    try {
      const settings = await this.action("get_shopping_settings", { config_entry_id: account, store });
      if (!dialog.open || account !== this.settingsAccount || account !== this.$("#account").value) return;
      this.renderStoreProducts(settings.products);
      this.setShoppingSettingsStatus("Catalog loaded. Save settings to apply it.");
    } catch (error) {
      this.setShoppingSettingsStatus(error.message || "Could not load the store catalog.", true);
    } finally {
      button.disabled = save.disabled = false;
    }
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
  addProduct(product, prepend = false) {
    const card = this.node("details");
    card.open = prepend || !product.name;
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
        if (!type.includes(value)) {
          const option = this.node("option", value ? `Unsupported: ${value}` : "Choose an option");
          option.value = "";
          input.append(option);
          input.setAttribute("aria-invalid", "true");
          input.onchange = () => input.removeAttribute("aria-invalid");
        }
        input.required = true;
        for (const choice of type) {
          const option = this.node("option", choice);
          option.value = choice;
          input.append(option);
        }
      } else {
        input.type = type || "text";
        if (key === "size") { input.min = "0.001"; input.max = "10000"; input.step = "any"; }
        if (key === "name") {
          input.required = true;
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
    const conversionLabel = this.node("label", "Recipe amounts per package (optional)");
    const conversions = this.node("textarea");
    conversions.name = "conversions";
    conversions.rows = 2;
    conversions.placeholder = "Example: 3.5 cup or 7 each, one per line";
    conversions.value = Object.entries(product.conversions || {})
      .map(([unit, amount]) => `${amount} ${unit}`).join("\n");
    conversions.disabled = !admin;
    conversionLabel.append(conversions);
    fieldsBox.append(conversionLabel);
    if (product.source?.startsWith("https://") && URL.canParse(product.source)) {
      const source = this.node("a", "Store package listing");
      source.href = product.source;
      source.target = "_blank";
      source.rel = "noopener noreferrer";
      fieldsBox.append(source);
    }
    if (admin) {
      const actions = this.node("div", undefined, "product-actions");
      const remove = this.node("button", "Remove group", "remove-product");
      remove.type = "button";
      remove.onclick = () => card.remove();
      actions.append(remove);
      fieldsBox.prepend(actions);
    }
    const list = this.$("#products");
    if (prepend) list.prepend(card);
    else list.append(card);
    return card;
  }
  async saveShoppingSettings() {
    const accountId = this.settingsAccount;
    const saveButton = this.$("#save-shopping-settings");
    if (!this._hass.user?.is_admin || saveButton.disabled || accountId !== this.$("#account").value) return;
    const settings = Object.fromEntries(
      [...this.$("#shopping-toggles").querySelectorAll("input")].map(input => [input.dataset.setting, input.checked])
    );
    settings.catalog_version = this.catalogVersion;
    if (this.showSources !== undefined) settings.show_sources = this.showSources;
    const products = [];
    for (const card of this.$("#products").querySelectorAll("[data-product]")) {
      const field = key => card.querySelector(`[name="${key}"]`).value;
      const name = field("name");
      const conversions = new Map();
      for (const line of field("conversions").split("\n").map(line => line.trim()).filter(Boolean)) {
        const parts = /^(\d+(?:\.\d+)?)\s+([a-z]+(?: [a-z]+)?)$/.exec(line);
        if (!parts || conversions.has(parts[2])) {
          this.setShoppingSettingsStatus(
            `${name} · Recipe amounts per package · Enter one amount and unit per line, such as “3.5 cup”. Use each unit once.`,
            true,
          );
          return;
        }
        conversions.set(parts[2], Number(parts[1]));
      }
      products.push({
        name,
        aliases: field("aliases").split(/[\n,]/).map(name => name.trim()).filter(Boolean),
        size: field("size") ? Number(field("size")) : null,
        unit: field("unit"),
        package: field("package"),
        source: card.dataset.source,
        conversions: Object.fromEntries(conversions),
      });
    }
    settings.products = products;
    this.setShoppingSettingsStatus("");
    saveButton.disabled = true;
    try {
      const saved = await this.action("save_shopping_settings", { config_entry_id: accountId, settings });
      const account = this.accounts.find(item => item.config_entry_id === accountId);
      if (account) account.shopping_settings = { enabled: saved.enabled, hide_staples: saved.hide_staples, combine: saved.combine };
      if (accountId !== this.$("#account").value) return;
      this.shoppingSettings = account?.shopping_settings;
      this.$("#hide-staples").checked = saved.hide_staples;
      this.$("#shopping-settings").close();
      await this.task(async () => {
        await this.loadWeek(false, true);
        if (accountId === this.$("#account").value) this.message("Shopping settings saved.");
      });
    } catch (error) {
      this.setShoppingSettingsStatus(error.message || "Could not save shopping settings.", true);
    } finally {
      saveButton.disabled = false;
    }
  }
  changeIngredientSelection(render = true) {
    if (render) this.renderIngredients();
    else this.selectionCount();
    this.refreshIngredientQuantities();
  }
  combineEnabled(group) {
    return this.combinePreferences.get(group) ?? this.shoppingSettings?.combine ?? true;
  }
  combineOverrides(keys) {
    return Object.fromEntries(keys.flatMap(key => {
      const group = this.shoppingDetails[key]?.combine_group;
      if (!group) return [];
      const preference = this.combinePreferences.get(JSON.stringify(group));
      return preference === undefined ? [] : [[key, preference]];
    }));
  }
  quantityPlanKey() {
    const keys = this.selectedIngredientKeys();
    return JSON.stringify([this.$("#account").value, this.dates(), keys, this.combineOverrides(keys)]);
  }
  mealDateLabel(sources) {
    if (!sources.some(source => this.datedIngredients.has(source.key))) return "";
    const dates = [...new Set(sources.map(source => source.date).filter(Boolean))].sort();
    if (!dates.length) return "";
    const format = new Intl.DateTimeFormat("en-US", {
      weekday: "long", month: "short", day: "numeric", timeZone: "UTC",
      ...(dates[0].slice(0, 4) !== dates.at(-1).slice(0, 4) ? { year: "numeric" } : {}),
    });
    return ` (for ${dates.map(date => format.format(new Date(date))).join("; ")})`;
  }
  renderIngredientQuantities() {
    const show = this.$("#show-quantities").checked;
    const plan = this.quantityPlan?.key === this.quantityPlanKey() ? this.quantityPlan : null;

    for (const [item, line] of this.quantityLines) {
      const key = item.key;
      const row = plan?.rowsByKey.get(key);
      const quantity = row || this.shoppingDetails[key]?.quantity;
      const why = this.quantityExplanations.get(item);
      line.hidden = !show;
      if (line.hidden) {
        why.hidden = true;
        continue;
      }
      const explanation = this.shoppingSettings?.enabled ? quantity?.explanation : "";
      why.children[1].textContent = explanation || "";
      why.hidden = !explanation;
      const individual = this.shoppingDetails[key]?.quantity;
      const text = (this.shoppingSettings?.enabled && individual?.text) || item.text;
      const total = row?.needed ? "\nTotal for all recipes: " + row.needed : "";
      line.textContent = text + this.mealDateLabel([item]) + total;
    }
  }
  async getQuantityPlan() {
    const key = this.quantityPlanKey();
    if (this.quantityPlan?.key === key) return this.quantityPlan;
    if (this.pendingQuantityPlan?.key === key) return this.pendingQuantityPlan.request;
    const account = this.$("#account").value;
    const dates = this.dates();
    const selectedKeys = this.selectedIngredientKeys();
    const overrides = this.combineOverrides(selectedKeys);
    const load = { key };
    load.request = this.action("preview_shopping_quantities", {
      config_entry_id: account, ...dates, selected_keys: selectedKeys,
      ...(Object.keys(overrides).length ? { combine_overrides: overrides } : {}),
    }).then(result => {
      if (this.pendingQuantityPlan !== load || key !== this.quantityPlanKey()) return null;
      const rowsByKey = new Map(result.rows.flatMap(row => row.keys.map(key => [key, row])));
      this.quantityPlan = { key, revision: result.revision, rowsByKey };
      return this.quantityPlan;
    }).finally(() => {
      if (this.pendingQuantityPlan === load) this.pendingQuantityPlan = null;
    });
    this.pendingQuantityPlan = load;
    return load.request;
  }
  async refreshIngredientQuantities() {
    const sequence = this.quantitySequence = (this.quantitySequence || 0) + 1;
    const status = this.$("#shopping-quantity-status");
    status.hidden = true;
    this.renderIngredientQuantities();
    if (!this.$("#show-quantities").checked || !this.shoppingSettings?.enabled ||
        !this.selectedIngredientKeys().length ||
        this.previewContext !== JSON.stringify([this.$("#account").value, this.dates()])) return;
    const key = this.quantityPlanKey();
    if (this.quantityPlan?.key === key) return;
    try {
      if (await this.getQuantityPlan() && sequence === this.quantitySequence) {
        this.renderIngredientQuantities();
        status.hidden = true;
      }
    } catch (error) {
      if (sequence === this.quantitySequence && key === this.quantityPlanKey()) {
        status.textContent = error.message || "Could not show shopping quantities.";
        status.hidden = false;
      }
    }
  }
  importStatus(text, error = false) {
    const status = this.$("#import-result");
    status.classList.toggle("error", error);
    status.textContent = text;
    if (error) status.scrollIntoView?.({ block: "nearest" });
  }
  async submitShoppingList() {
    if (this.importInFlight || this.preparingImport) return;
    if (this.pantryBusy || this.savingList) {
      this.importStatus("Wait for the current settings to finish saving, then try again.", true);
      return;
    }
    this.importStatus("Adding to shopping list…");
    try {
      const added = await this.addToShoppingList();
      if (added === undefined) this.importStatus("Selection changed. Review the ingredients and try again.", true);
    } catch (error) {
      this.importStatus("Could not confirm shopping list additions. " + (error.message || "Check the list before retrying."), true);
    }
  }
  async addToShoppingList() {
    if (!this.shoppingSettings?.enabled || !this.selectedIngredientKeys().length ||
        !this.$("#todo").value ||
        this.previewContext !== JSON.stringify([this.$("#account").value, this.dates()])) {
      return this.importIngredients();
    }
    if (this.importInFlight || this.preparingImport || this.pantryBusy || this.savingList) return;
    const todo = this.$("#todo").value;
    const key = this.quantityPlanKey();
    this.preparingImport = true;
    this.updateImportButton();
    try {
      const plan = await this.getQuantityPlan();
      if (!plan || key !== this.quantityPlanKey() || todo !== this.$("#todo").value ||
          this.shoppingStale || !this._hass.user?.is_admin) return;
      this.renderIngredientQuantities();
      const datedKeys = new Set();
      for (const row of new Set(plan.rowsByKey.values())) {
        if (row.sources.some(source => this.datedIngredients.has(source.key))) {
          for (const source of row.sources) if (source.date) datedKeys.add(source.key);
        }
      }
      return await this.importIngredients(plan.revision, [...datedKeys].sort());
    } catch (error) {
      if (key === this.quantityPlanKey()) {
        this.quantityPlan = null;
        this.refreshIngredientQuantities();
      }
      throw error;
    } finally {
      this.preparingImport = false;
      this.updateImportButton();
    }
  }
  updateImportButton() {
    this.$("#import").disabled = !!(this.shoppingStale || !this._hass.user?.is_admin ||
      this.preparingImport || this.importInFlight);
  }
  async importIngredients(planRevision = null, datedIngredientKeys = this.selectedIngredientKeys().filter(key => this.datedIngredients.has(key)).sort()) {
    if (this.pantryBusy || this.importInFlight || this.savingList) return;
    const context = JSON.stringify([this.$("#account").value, this.dates()]);
    if (context !== this.previewContext) { this.importStatus("Refresh the meal plan after changing the account or date range.", true); return false; }
    if (!this.selectedIngredientKeys().length) { this.importStatus("Select at least one visible ingredient.", true); return false; }
    if (!this.$("#todo").value) { this.importStatus("Choose a shopping list first.", true); return false; }
    const body = { config_entry_id: this.$("#account").value, ...this.dates(), selected_keys: this.selectedIngredientKeys(), todo_entity: this.$("#todo").value, acknowledge_issues: this.$("#acknowledge").checked };
    if (planRevision) {
      body.plan_revision = planRevision;
      const overrides = this.combineOverrides(body.selected_keys);
      if (Object.keys(overrides).length) body.combine_overrides = overrides;
    }
    if (datedIngredientKeys.length) body.dated_ingredient_keys = datedIngredientKeys;
    const fingerprint = JSON.stringify(body);
    if (!this.pendingImport || this.pendingImport.fingerprint !== fingerprint) this.pendingImport = { fingerprint, import_id: this.uuid() };
    this.importInFlight = true; this.$("#import").disabled = true; this.renderPantry(); this.renderIngredients();
    try {
      const result = await this.action("import_ingredients", { ...body, import_id: this.pendingImport.import_id });
      if (context !== JSON.stringify([this.$("#account").value, this.dates()])) {
        this.importStatus("The meal plan changed during import. Check the original shopping list before retrying.", true);
        return false;
      }
      const uncertain = new Set(result.uncertain_keys);
      const names = this.items.filter(item => uncertain.has(item.key)).map(item => item.text);
      const incomplete = uncertain.size || result.not_attempted_keys.length;
      const summary = `${result.added_keys.length} ingredient lines added, ${result.skipped_keys.length} already imported.`;
      const problem = uncertain.size ? ` Could not confirm ${names.join(", ") || "some items"}. Check the list before retrying.` : "";
      const skipped = result.not_attempted_keys.length ? ` ${result.not_attempted_keys.length} not attempted.` : "";
      this.importStatus([summary, result.detail, problem.trim(), skipped.trim()].filter(Boolean).join(" "), !!incomplete || !!result.detail);
      for (const key of [...result.added_keys, ...result.skipped_keys]) this.selected.delete(key);
      return true;
    } finally {
      this.importInFlight = false;
      this.updateImportButton();
      this.renderPantry();
      this.renderIngredients();
      this.refreshIngredientQuantities();
    }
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
      if (pending.action === "delete_recipe") { this.recipe = null; this.$("#recipe-dialog").close(); }
      const recipeId = this.recipe?.id;
      this.task(async () => { await this.loadWeek(); await this.search(); if (this.$("#recipe-dialog").open && context.account === this.$("#account").value && recipeId && context.kind === "recipe" && context.id === recipeId && pending.action !== "delete_recipe") await this.showRecipe(recipeId); });
    } else { this.$("#edit-message").textContent = result.state === "conflict" ? "The record changed. Close this form and open it again to review the latest version." : "The result is not confirmed yet. Check the saved edit before making another change."; this.$("#edit-status").style.display = "inline-block"; }
  }
}
if (!customElements.get("recipe-keeper-panel")) customElements.define("recipe-keeper-panel", RecipeKeeperPanel);
