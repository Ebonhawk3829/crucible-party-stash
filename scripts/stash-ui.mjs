/* ─── Stash UI ───────────────────────────────────────────────────
 * What the Shared Stash tab shows, and what its buttons do.
 *
 * Rows carry the same attributes as Crucible's own inventory rows, so hover
 * cards, tag tooltips and dragging are the system's, not ours.
 * ──────────────────────────────────────────────────────────────── */

import {
  MODULE_ID,
  _stashItems, _stashTransaction, _awaitsConversion, _isStackable,
  _getCurrency, _formatCurrency, _isShapedCurrency, _resolveGroupMembers, _log,
  _itemValueInfo
} from "./stash-data.mjs";
import { _oldEntries } from "./stash-convert.mjs";
import { _promptQuantity, _pickRecipient } from "./stash-dialogs.mjs";
import {
  _giveItem, _takeCurrency, _splitCurrency, _depositCurrency, _createCurrency, _exchangeCurrency
} from "./stash-transfer.mjs";
import { SALE_ACTIONS, TEMPLATE_SALE, _hasLastSale, _saleRowContext, _splitSalePile } from "./stash-sale.mjs"; // SELL PILE

export const TEMPLATE_STASH = `modules/${MODULE_ID}/templates/stash-panel.hbs`;

/* Every template the panel needs. */
export const STASH_TEMPLATES = [TEMPLATE_STASH, TEMPLATE_SALE]; // SELL PILE

/* ─── Item type grouping ───
 * The item type is shown once as a group heading rather than on every row.
 * The first five are in Crucible's own inventory order; it defines no order for
 * the other two, so their place here is our convention.
 */
const TYPE_ORDER = ["weapon", "armor", "accessory", "tool", "consumable", "loot", "schematic"];

/** Group rows by item type. Only types with something in them get a heading. */
function _groupRows(rows) {
  const rank = type => (TYPE_ORDER.indexOf(type) + 1) || Infinity;
  return Object.entries(Object.groupBy(rows, r => r.type))
    .map(([type, items]) => ({ key: type, label: game.i18n.localize(CONFIG.Item.typeLabels[type] ?? type), items }))
    .sort((a, b) => (rank(a.key) - rank(b.key)) || a.label.localeCompare(b.label));
}

/** Name A→Z, then value high→low, so the best of a cluster of same-named items reads first. */
function _compareRows(a, b) {
  return a.name.localeCompare(b.name) || (b.value.unit - a.value.unit);
}

/**
 * Whether the acting user can hand items to at least one party member. That
 * creates an Item on the recipient, so owning the group alone isn't enough.
 */
function _canGiveToAnyone(groupActor) {
  return _resolveGroupMembers(groupActor).some(a => a.isOwner);
}

function _prepareRow(item) {
  const value = _itemValueInfo(item);
  const tags = item.getTags();
  // Nothing in a stash is equipped; saying so on every row is just noise.
  if (!item.system.equipped) delete tags.equipped;
  return {
    id: item.id, uuid: item.uuid, name: item.name, img: item.img, type: item.type,
    tags, value,
    isStackable: _isStackable(item),
    sale: _saleRowContext(item, value) // SELL PILE
  };
}

/* ─── Build the stash panel context ───
 * The stash is a native template part of the group sheet (see main.mjs), so
 * Foundry renders templates/stash-panel.hbs itself. This is merged into
 * Crucible's own group-sheet context. */
export function _prepareStashContext(groupActor, isEditable) {
  const awaiting = _awaitsConversion(groupActor);
  const rows = awaiting ? [] : _stashItems(groupActor).map(_prepareRow).sort(_compareRows);
  const { kept, pile } = _splitSalePile(rows); // SELL PILE
  const groups = _groupRows(kept);
  if (pile) groups.push(pile); // SELL PILE

  // Denomination chips render highest-value first (pp → cp)
  const currencyList = Object.entries(crucible.CONFIG.currency)
    .toSorted((a, b) => b[1].multiplier - a[1].multiplier)
    .map(([key, denom]) => ({ key, ...denom }));

  const isGM = game.user.isGM;
  return {
    groups,
    isEmpty: !rows.length && !awaiting,
    awaitingConversion: awaiting,
    unconverted: (isGM && !awaiting) ? _oldEntries(groupActor).length : 0,
    canChangeStash: isEditable && !awaiting,
    pool: _getCurrency(groupActor),
    shapedCurrency: _isShapedCurrency(),
    currencyList,
    isGM,
    canGive: _canGiveToAnyone(groupActor),
    hasLastSale: _hasLastSale(groupActor), // SELL PILE
    // Role-aware button framing: GM hands out ("give"), player takes ("take")
    giveActionLabel: `CRUCIBLE_PARTY_STASH.${isGM ? "GiveToCharacter" : "TakeFromStash"}`,
    giveActionIcon: isGM ? "fa-solid fa-hand-holding" : "fa-solid fa-hand-holding-dollar",
    formatCurrency: _formatCurrency
  };
}

/* ─── Actions ───
 * Uses data-stash-action instead of data-action to prevent Foundry's
 * ApplicationV2 action system from intercepting clicks. Each handler gets the
 * group actor and, for buttons on a row, the item's id. */

const ACTIONS = {
  currencyTake: _takeCurrency,
  currencyDeposit: _depositCurrency,
  currencySplit: _splitCurrency,
  currencyCreate: _createCurrency,
  currencyExchange: _exchangeCurrency,
  open: (groupActor, id) => groupActor.items.get(id)?.sheet.render({ force: true }),
  editQty: _editQuantity,
  give: _pickAndGive,
  remove: _removeItem,
  ...SALE_ACTIONS // SELL PILE
};

export function _activateStashListeners(stashTab, groupActor) {
  stashTab.addEventListener("click", async ev => {
    const button = ev.target.closest("[data-stash-action]");
    if (!button) return;
    ev.preventDefault();
    ev.stopPropagation();
    const id = button.closest("[data-item-id]")?.dataset.itemId;
    _log("click", button.dataset.stashAction, id);
    try {
      await ACTIONS[button.dataset.stashAction]?.(groupActor, id);
    } catch (err) {
      if (id && !groupActor.items.has(id)) {
        ui.notifications.warn("CRUCIBLE_PARTY_STASH.ItemGone", { localize: true });
        return;
      }
      console.error(`${MODULE_ID} | "${button.dataset.stashAction}" failed`, err);
      ui.notifications.error("CRUCIBLE_PARTY_STASH.ActionFailed", { localize: true });
    }
  });

  // Highlight the tab while something is dragged over it. The drop itself is
  // handled for the whole sheet: see onDropActorSheetData.
  stashTab.addEventListener("dragover", () => stashTab.classList.add("drag-over"));
  stashTab.addEventListener("dragleave", ev => {
    if (!stashTab.contains(ev.relatedTarget)) stashTab.classList.remove("drag-over");
  });
  stashTab.addEventListener("drop", () => stashTab.classList.remove("drag-over"));
}

/* The dialog runs outside the lock; the item is looked up again inside. */
async function _editQuantity(groupActor, id) {
  const item = groupActor.items.get(id);
  if (!item) return;
  const current = item.system.quantity;
  const quantity = await _promptQuantity(
    game.i18n.localize("CRUCIBLE_PARTY_STASH.EditQuantityLabel"),
    Number.MAX_SAFE_INTEGER,
    game.i18n.localize("CRUCIBLE_PARTY_STASH.EditQuantityTitle"),
    current,
    game.i18n.localize("CRUCIBLE_PARTY_STASH.Confirm")
  );
  if (!quantity || (quantity === current)) return;
  const done = await _stashTransaction(groupActor, tx => tx.setQuantity(id, quantity));
  if (done) ui.notifications.info(game.i18n.format("CRUCIBLE_PARTY_STASH.QuantityUpdated", { name: item.name, quantity }));
}

async function _removeItem(groupActor, id) {
  const removed = await _stashTransaction(groupActor, tx => tx.remove(id));
  if (removed) ui.notifications.info(game.i18n.format("CRUCIBLE_PARTY_STASH.ItemRemoved", { name: removed.name }));
}

async function _pickAndGive(groupActor, id) {
  const members = _resolveGroupMembers(groupActor);
  if (!members.length) {
    ui.notifications.warn("CRUCIBLE_PARTY_STASH.NoMembers", { localize: true });
    return;
  }
  // Only offer characters this user can actually put things on.
  const owned = members.filter(a => a.isOwner);
  if (!owned.length) {
    ui.notifications.warn("CRUCIBLE_PARTY_STASH.NoOwnedCharacter", { localize: true });
    return;
  }
  // A GM is handing out loot ("give"), a player is helping themselves ("take").
  const isGM = game.user.isGM;
  const picked = await _pickRecipient(
    Object.fromEntries(owned.map(a => [a.id, a.name])),
    game.i18n.localize(`CRUCIBLE_PARTY_STASH.${isGM ? "GiveItem" : "TakeItem"}`),
    game.i18n.localize(`CRUCIBLE_PARTY_STASH.${isGM ? "Give" : "Take"}`)
  );
  const target = owned.find(a => a.id === picked);
  if (target) await _giveItem(groupActor, id, target, isGM ? "ItemGiven" : "ItemTaken");
}
