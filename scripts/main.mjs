/* ─── Crucible Party Stash ───────────────────────────────────────
 * Entry point: settings, template loading and hook registrations.
 *
 * Delegates to:
 *   stash-data.mjs     — reading and changing the stash and the currency pool
 *   stash-transfer.mjs — moving items and coin between the stash and characters
 *   stash-ui.mjs       — what the stash tab shows and what its buttons do
 *   stash-sale.mjs     — Sell Pile (temporary, until Crucible has trading)
 *   stash-convert.mjs  — one-time conversion of stashes made by 1.x
 *   group-shim.mjs     — lets group actors hold weapons and armor
 * ──────────────────────────────────────────────────────────────── */

import { MODULE_ID, canUseStash, _log } from "./stash-data.mjs";
import { _installGroupStandIns } from "./group-shim.mjs";
import { _convertStashes } from "./stash-convert.mjs";
import { onDropActorSheetData } from "./stash-transfer.mjs";
import { STASH_TEMPLATES, TEMPLATE_STASH, _prepareStashContext, _activateStashListeners } from "./stash-ui.mjs";
import { _registerSaleSettings } from "./stash-sale.mjs"; // SELL PILE

Hooks.once("init", async () => {
  console.log(`${MODULE_ID} | Initializing`);

  game.settings.register(MODULE_ID, "stashCapacity", {
    name: "CRUCIBLE_PARTY_STASH.StashCapacity",
    hint: "CRUCIBLE_PARTY_STASH.StashCapacityHint",
    scope: "world", config: true, type: Number, default: 0
  });

  game.settings.register(MODULE_ID, "confirmTransfer", {
    name: "CRUCIBLE_PARTY_STASH.ConfirmTransfer",
    hint: "CRUCIBLE_PARTY_STASH.ConfirmTransferHint",
    scope: "world", config: true, type: Boolean, default: true
  });

  game.settings.register(MODULE_ID, "shapedCurrency", {
    name: "CRUCIBLE_PARTY_STASH.ShapedCurrency",
    hint: "CRUCIBLE_PARTY_STASH.ShapedCurrencyHint",
    scope: "world", config: true, type: Boolean, default: true
  });

  _registerSaleSettings(); // SELL PILE

  game.settings.register(MODULE_ID, "minRole", {
    name: "CRUCIBLE_PARTY_STASH.MinRole",
    hint: "CRUCIBLE_PARTY_STASH.MinRoleHint",
    scope: "world",
    config: true,
    type: new foundry.data.fields.NumberField({
      initial: CONST.USER_ROLES.PLAYER,
      choices: {
        [CONST.USER_ROLES.PLAYER]: "USER.RolePlayer",
        [CONST.USER_ROLES.TRUSTED]: "USER.RoleTrusted",
        [CONST.USER_ROLES.ASSISTANT]: "USER.RoleAssistant",
        [CONST.USER_ROLES.GAMEMASTER]: "USER.RoleGamemaster"
      }
    })
  });

  game.settings.register(MODULE_ID, "debugLogging", {
    name: "CRUCIBLE_PARTY_STASH.DebugLogging",
    hint: "CRUCIBLE_PARTY_STASH.DebugLoggingHint",
    scope: "client", config: true, type: Boolean, default: false
  });

  // Written by 1.x to note which system updates its stash copies had been
  // refreshed for. Only read now, while converting: see stash-convert.mjs.
  game.settings.register(MODULE_ID, "completedMigrations", {
    scope: "world", config: false, type: Array, default: []
  });

  await foundry.applications.handlebars.loadTemplates(STASH_TEMPLATES);
});

// The last hook before Foundry builds the world's actors, which happens before
// `setup`. Any later and stashed weapons and armor would load broken.
Hooks.once("i18nInit", _installGroupStandIns);

// Patched after `init` so Crucible has finished exposing its API, and before
// `ready` so no group sheet has rendered yet.
Hooks.once("setup", () => {
  const sheetClass = crucible?.api?.applications?.CrucibleGroupActorSheet;
  if (!sheetClass) {
    console.error(`${MODULE_ID} | CrucibleGroupActorSheet not found — the Shared Stash tab is unavailable.`);
    return;
  }
  _enableGroupSheetResizing(sheetClass);
  _registerGroupSheetStashTab(sheetClass);
});

/* ─── Sheet Resizing ───
 * Crucible's group sheet declares a fixed default size and leaves ApplicationV2's
 * `window.resizable` default of false, so the window has no resize handle. Opt in
 * so the stash tab and members list can use more of a wide display. */

function _enableGroupSheetResizing(sheetClass) {
  sheetClass.DEFAULT_OPTIONS.window ??= {};
  sheetClass.DEFAULT_OPTIONS.window.resizable = true;
}

/* ─── Native Tab Integration ───
 *
 * Crucible 0.11.2 rebuilt CrucibleGroupActorSheet as a set of template parts
 * with its own tab group (Members / Milestones). Rather than injecting our own
 * tab bar and moving the sheet's DOM around, we register the Shared Stash as a
 * first-class part and tab of that sheet:
 *
 *   - a `stash` template part renders templates/stash-panel.hbs
 *   - a `stash` entry in TABS.sheet adds the navigation button
 *
 * The system's own tab navigation and ApplicationV2#changeTab then handle
 * showing and hiding the panel, so the stash tab coexists with Members and
 * Milestones instead of competing with them. */

function _registerGroupSheetStashTab(sheetClass) {
  sheetClass.PARTS.stash = {
    template: TEMPLATE_STASH,
    scrollable: [".stash-scroll"]
  };
  sheetClass.TABS.sheet.tabs.push({ id: "stash", icon: "fa-solid fa-box-open" });

  // Remember the tab the user selects so it survives a re-render. Crucible
  // forces the Members tab for groups that do not track advancement (it renders
  // no tab navigation for those), which would otherwise yank the user back to
  // Members on every stash update.
  const changeTab = sheetClass.prototype.changeTab;
  sheetClass.prototype.changeTab = function (tab, group, options) {
    const result = changeTab.call(this, tab, group, options);
    if (group === "sheet") this._stashPreferredTab = tab;
    return result;
  };

  // Supply the stash context to the part, and hide the tab entirely when the
  // acting user does not meet the configured minimum role.
  const prepareContext = sheetClass.prototype._prepareContext;
  sheetClass.prototype._prepareContext = async function (options) {
    const context = await prepareContext.call(this, options);
    if (!canUseStash() || this.actor?.type !== "group") {
      if (context.tabs) delete context.tabs.stash;
      return context;
    }
    const preferred = this._stashPreferredTab;
    if (preferred && this.tabGroups.sheet !== preferred) {
      this.tabGroups.sheet = preferred;
      context.tabs = this._prepareTabs("sheet");
    }
    Object.assign(context, _prepareStashContext(this.actor, this.isEditable));
    return context;
  };

  // Drop the part (not just the nav entry) when the user cannot use the stash,
  // and fall back to Members if a previous session left Stash selected.
  const configureRenderParts = sheetClass.prototype._configureRenderParts;
  sheetClass.prototype._configureRenderParts = function (options) {
    const parts = configureRenderParts.call(this, options);
    if (!canUseStash()) {
      delete parts.stash;
      if (this.tabGroups?.sheet === "stash") this.tabGroups.sheet = "members";
    }
    return parts;
  };
}

/* ─── Fallback Tab Navigation ───
 * Groups that do not track advancement render no tab navigation of their own
 * (Crucible drops the `tabs` part), which would leave the stash unreachable.
 * In that case we add a minimal Members/Stash nav so the tab can be opened. */

function _ensureStashTabNav(app, element) {
  const content = element.querySelector(".window-content");
  if (!content || content.querySelector("nav.tabs")) return;

  const active = app.tabGroups?.sheet ?? "members";
  const nav = document.createElement("nav");
  nav.className = "sheet-tabs tabs";
  nav.setAttribute("aria-roledescription", game.i18n.localize("SHEETS.FormNavLabel"));
  for (const { id, icon, label } of [
    { id: "members", icon: "fa-solid fa-users", label: "ACTOR.GROUP.TABS.members" },
    { id: "stash", icon: "fa-solid fa-box-open", label: "ACTOR.GROUP.TABS.stash" }
  ]) {
    const button = document.createElement("a");
    button.dataset.action = "tab";
    button.dataset.group = "sheet";
    button.dataset.tab = id;
    if (id === active) button.classList.add("active");
    button.innerHTML = `<i class="${icon}" inert></i><span>${game.i18n.localize(label)}</span>`;
    nav.appendChild(button);
  }

  const header = content.querySelector(".group-header");
  if (header) header.after(nav);
  else content.prepend(nav);
}

Hooks.on("renderCrucibleGroupActorSheet", (app, element) => {
  if (app.actor?.type !== "group") return;

  if (!canUseStash()) return;

  const section = element.querySelector('.tab[data-group="sheet"][data-tab="stash"]');
  if (!section) return;

  _ensureStashTabNav(app, element);

  // Re-renders replace the part's DOM, so a fresh element gets fresh listeners.
  // The guard avoids double-binding when the part was not re-rendered.
  if (section.dataset.stashReady) return;
  section.dataset.stashReady = "1";

  _log("renderCrucibleGroupActorSheet", {
    actorId: app.actor.id,
    isEditable: app.isEditable,
    isGM: game.user.isGM,
    role: game.user.role
  });

  _activateStashListeners(section, app.actor);
});

Hooks.on("dropActorSheetData", onDropActorSheetData);

Hooks.once("ready", async () => {
  // Crucible exposes `crucible.migrating`, a Promise which resolves once the
  // world is known to be at the current system version. A world which needs
  // migration never resolves it — migration always ends in a page reload, so we
  // resume on the next load against fully migrated data instead.
  await game.system.migrating;

  // Exactly one client converts old stashes. Others wait for the result.
  if (game.users.activeGM?.isSelf) await _convertStashes();

  // A group imported while the world is running may still have an old stash.
  Hooks.on("createActor", actor => {
    if ((actor.type === "group") && game.users.activeGM?.isSelf) _convertStashes([actor]);
  });

  console.log(`${MODULE_ID} | Ready. FVTT ${game.version}, Crucible ${game.system.version}`);
});
