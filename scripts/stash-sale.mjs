/* ─── Sell Pile, Sell All, Undo ──────────────────────────────────
 * TEMPORARY FEATURE. Crucible is getting its own trade system, and once that is
 * released this whole feature goes. It is kept in its own files so that removing
 * it is a delete rather than a surgery:
 *
 *   scripts/stash-sale.mjs     (this file)
 *   templates/stash-sale.hbs
 *   styles/stash-sale.css
 *
 * The rest of the module touches it only on lines marked "SELL PILE" (search for
 * that), plus the two file entries above in module.json and the sale strings in
 * lang/en.json.
 *
 * Data it leaves behind, for whoever writes the removal: a `forSale` flag on
 * stash items (clear it, then combine stacks that were only kept apart by it)
 * and a `lastSale` flag on group actors.
 * ──────────────────────────────────────────────────────────────── */

import {
  MODULE_ID, _stashTransaction, _stashItems, _canStack, _isStackable,
  _itemValueInfo, _formatCurrency, _normalizeShape
} from "./stash-data.mjs";
import { _promptQuantity } from "./stash-dialogs.mjs";

export const TEMPLATE_SALE = `modules/${MODULE_ID}/templates/stash-sale.hbs`;

const FLAG = "forSale";

export function _registerSaleSettings() {
  game.settings.register(MODULE_ID, "sellMultiplierMax", {
    name: "CRUCIBLE_PARTY_STASH.SellMultiplierMax",
    hint: "CRUCIBLE_PARTY_STASH.SellMultiplierMaxHint",
    scope: "world",
    config: true,
    type: new foundry.data.fields.NumberField({
      required: true, integer: true, min: 1, initial: 200
    })
  });
}

/* ─── Marking items ─── */

/**
 * Whether an item (or item data) sits in the Sell Pile.
 * @param {Item|object} item
 * @returns {boolean}
 */
export function _isForSale(item) {
  return item.flags?.[MODULE_ID]?.[FLAG] === true;
}

/** Copy of some item data, placed in or out of the Sell Pile. */
export function _withPile(data, forSale) {
  data = foundry.utils.deepClone(data);
  data.flags ??= {};
  delete data.flags[MODULE_ID];
  if (forSale) data.flags[MODULE_ID] = { [FLAG]: true };
  return data;
}

/* Valueless items are kept out, so a sale can never vend something for nothing. */
function _isSaleable(item) {
  return _itemValueInfo(item).total > 0;
}

/**
 * Decide which pile a deposit joins, given what is already in the stash. Asks
 * only when the same item exists in BOTH piles; otherwise the deposit joins the
 * pile that has it, or starts in holding.
 * @param {Actor} groupActor
 * @param {Item} item     the item being deposited
 * @param {object} data   its data, ready for the stash
 * @returns {Promise<object|null>} the data marked accordingly, or null if cancelled
 */
export async function _choosePile(groupActor, item, data) {
  if (!_isSaleable(item)) return data;
  const same = _stashItems(groupActor).filter(i => _canStack(_withPile(i.toObject(), false), data));
  let forSale = same.some(_isForSale);
  if (forSale && !same.every(_isForSale)) {
    forSale = await _promptPile();
    if (forSale === null) return null;
  }
  return _withPile(data, forSale);
}

/** @returns {Promise<boolean|null>} true = Sell Pile, false = keep, null = cancelled */
async function _promptPile() {
  const picked = await foundry.applications.api.DialogV2.wait({
    window: { title: game.i18n.localize("CRUCIBLE_PARTY_STASH.PileTitle"), icon: "fa-solid fa-tag" },
    content: `<div class="stash-dialog-content"><p>${game.i18n.localize("CRUCIBLE_PARTY_STASH.PilePrompt")}</p></div>`,
    buttons: [
      { action: "sell", label: game.i18n.localize("CRUCIBLE_PARTY_STASH.PileSell"), icon: "fa-solid fa-sack-dollar" },
      { action: "keep", label: game.i18n.localize("CRUCIBLE_PARTY_STASH.PileKeep"), icon: "fa-solid fa-box" }
    ],
    rejectClose: false
  });
  if (picked === "sell") return true;
  if (picked === "keep") return false;
  return null;
}

/* ─── Display ─── */

/** What templates/stash-sale.hbs needs to draw one row's pile toggle. */
export function _saleRowContext(item, value) {
  const forSale = _isForSale(item);
  let tooltip = "NoSaleValue";
  if (forSale) tooltip = "MoveOutOfSellPile";
  else if (value.total > 0) tooltip = "MoveToSellPile";
  return {
    forSale,
    // One already in the pile must be movable out, even if it lost its value.
    canToggle: forSale || (value.total > 0),
    tooltip: `CRUCIBLE_PARTY_STASH.${tooltip}`
  };
}

/**
 * Take the rows marked for sale out of the list and group them.
 * @param {object[]} rows
 * @returns {{kept: object[], pile: object|null}}
 */
export function _splitSalePile(rows) {
  const items = rows.filter(r => r.sale.forSale);
  if (!items.length) return { kept: rows, pile: null };
  return {
    kept: rows.filter(r => !r.sale.forSale),
    pile: {
      key: "sellPile",
      label: game.i18n.localize("CRUCIBLE_PARTY_STASH.SellPile"),
      isSellPile: true,
      totalLabel: _formatCurrency(items.reduce((sum, r) => sum + r.value.total, 0)),
      items
    }
  };
}

export function _hasLastSale(groupActor) {
  return !!groupActor.getFlag(MODULE_ID, "lastSale");
}

/* ─── Actions ─── */

/** Handlers for this feature's data-stash-action buttons. */
export const SALE_ACTIONS = {
  togglePile: _togglePile,
  sellAll: _sellAll,
  undoSale: _undoSale
};

/* Move an item between holding and the Sell Pile. For a stack the user picks how
 * many units to move. The dialog runs outside the lock; the item is looked up
 * again inside. */
async function _togglePile(groupActor, id) {
  const item = groupActor.items.get(id);
  if (!item) return;
  const forSale = !_isForSale(item);
  if (forSale && !_isSaleable(item)) {
    ui.notifications.warn("CRUCIBLE_PARTY_STASH.NoSaleValue", { localize: true });
    return;
  }

  let quantity = item.system.quantity;
  if (_isStackable(item) && (quantity > 1)) {
    quantity = await _promptQuantity(
      game.i18n.localize("CRUCIBLE_PARTY_STASH.MovePileQuantity"),
      quantity,
      game.i18n.localize(`CRUCIBLE_PARTY_STASH.${forSale ? "MoveToSellPile" : "MoveToHolding"}`),
      quantity,
      game.i18n.localize("CRUCIBLE_PARTY_STASH.Confirm")
    );
    if (!quantity) return;
  }

  const result = await _stashTransaction(groupActor, tx => {
    const source = tx.get(id);
    if (!source) return null;
    const available = source.system.quantity;
    const moved = _withPile(source, forSale);

    // The whole item moves: join a matching stack over there, or switch pile.
    if (quantity >= available) {
      const dest = tx.find(d => (d._id !== id) && _canStack(d, moved));
      if (dest) {
        tx.setQuantity(dest._id, dest.system.quantity + available);
        tx.remove(id);
      }
      else tx.setItemFlag(id, FLAG, forSale || undefined);
      return { name: source.name, quantity: available, partial: false };
    }

    // Part of a stack moves.
    moved.system.quantity = quantity;
    delete moved._id;
    if (!tx.deposit(moved)) return { full: tx.capacity.max };
    tx.setQuantity(id, available - quantity);
    return { name: source.name, quantity, partial: true };
  });
  if (!result) return;
  if (result.full) {
    ui.notifications.warn(game.i18n.format("CRUCIBLE_PARTY_STASH.StashFull", { capacity: result.full }));
    return;
  }
  const key = `${forSale ? "MovedToSellPile" : "MovedToHolding"}${result.partial ? "Partial" : ""}`;
  ui.notifications.info(game.i18n.format(`CRUCIBLE_PARTY_STASH.${key}`, result));
}

/* Sell All (GM): ask for the merchant's offer, then turn the pile into coin. */
async function _sellAll(groupActor) {
  if (!game.user.isGM) return;
  const pile = _stashItems(groupActor).filter(_isForSale);
  if (!pile.length) {
    ui.notifications.warn("CRUCIBLE_PARTY_STASH.SellPileEmpty", { localize: true });
    return;
  }
  const baseTotal = pile.reduce((sum, i) => sum + _itemValueInfo(i).total, 0);
  const max = Math.max(Number(game.settings.get(MODULE_ID, "sellMultiplierMax")) || 200, 1);
  const pct = await _promptSellPct(baseTotal, pile.length, max);
  if (pct === null) return;

  try {
    const sale = await _sellPile(groupActor, pct);
    if (!sale) {
      ui.notifications.warn("CRUCIBLE_PARTY_STASH.SellPileEmpty", { localize: true });
      return;
    }
    ui.notifications.info(game.i18n.format("CRUCIBLE_PARTY_STASH.SellAllDone", {
      count: sale.entries.length, amount: _formatCurrency(sale.currencyAdded)
    }));
  } catch (err) {
    console.error(`${MODULE_ID} | Sell All failed`, err);
    ui.notifications.error("CRUCIBLE_PARTY_STASH.SellAllFailed", { localize: true });
  }
}

/**
 * Sell everything in the Sell Pile for `pct` percent of its value. The sale is
 * recorded so it can be undone; each sale replaces the previous record.
 * @returns {Promise<object|null>} the sale record, or null if the pile is empty
 */
export async function _sellPile(groupActor, pct) {
  return _stashTransaction(groupActor, tx => {
    const pile = _stashItems(groupActor).filter(_isForSale);
    if (!pile.length) return null;
    const baseTotal = pile.reduce((sum, i) => sum + _itemValueInfo(i).total, 0);
    const payout = Math.max(Math.round(baseTotal * (Number(pct) || 0) / 100), 0);
    const currencyAdded = _normalizeShape(crucible.api.documents.CrucibleActor.allocateCurrency(payout));

    const sale = { at: Date.now(), pct, baseTotal, payout, currencyAdded, entries: pile.map(i => tx.remove(i.id)) };
    tx.addCurrency(currencyAdded);
    tx.setActorFlag("lastSale", sale);
    return sale;
  });
}

async function _undoSale(groupActor) {
  if (!game.user.isGM) return;
  try {
    const result = await _undoLastSale(groupActor);
    if (!result) return;
    if (result.insufficient) {
      ui.notifications.warn("CRUCIBLE_PARTY_STASH.UndoBlockedInsufficient", { localize: true });
      return;
    }
    ui.notifications.info(game.i18n.format("CRUCIBLE_PARTY_STASH.UndoSaleDone", {
      count: result.entries.length, amount: _formatCurrency(result.payout)
    }));
  } catch (err) {
    console.error(`${MODULE_ID} | Undo sale failed`, err);
    ui.notifications.error("CRUCIBLE_PARTY_STASH.UndoSaleFailed", { localize: true });
  }
}

/**
 * Undo the most recent sale: the same items return to the Sell Pile and the coin
 * is taken back out of the pool. Changes nothing if the pool can't cover it.
 * @returns {Promise<object|null>} the undone sale, {insufficient: true}, or null
 */
export async function _undoLastSale(groupActor) {
  return _stashTransaction(groupActor, tx => {
    const sale = groupActor.getFlag(MODULE_ID, "lastSale");
    if (!sale?.entries?.length) return null;
    if (!tx.subtractCurrency(sale.currencyAdded)) return { insufficient: true };
    // Capacity is ignored on purpose: undo is a corrective action.
    for (const data of sale.entries) tx.add(data);
    tx.setActorFlag("lastSale", null);
    return sale;
  });
}

/* Slider + number box with a live payout preview. */
async function _promptSellPct(baseTotal, count, max) {
  const initial = Math.min(100, max);
  const preview = pct => game.i18n.format("CRUCIBLE_PARTY_STASH.SellPilePreview", {
    offer: _formatCurrency(Math.round(baseTotal * pct / 100)), pct
  });
  const content = `<div class="stash-dialog-content stash-sell-dialog">
    <p class="hint">${game.i18n.format("CRUCIBLE_PARTY_STASH.SellPileSummary", { count, value: _formatCurrency(baseTotal) })}</p>
    <div class="form-group">
      <label>${game.i18n.localize("CRUCIBLE_PARTY_STASH.SellPileOfferLabel")}</label>
      <div class="form-fields stash-sell-amount">
        <input name="slider" type="range" min="0" max="${max}" step="1" value="${initial}">
        <input name="pct" type="number" min="0" max="${max}" step="1" value="${initial}">
        <span>%</span>
      </div>
    </div>
    <p class="stash-sell-preview">${preview(initial)}</p>
  </div>`;
  const read = form => Math.clamp(Math.trunc(Number(form.elements.pct.value) || 0), 0, max);

  const pct = await foundry.applications.api.DialogV2.prompt({
    window: { title: game.i18n.localize("CRUCIBLE_PARTY_STASH.SellAllTitle"), icon: "fa-solid fa-sack-dollar" },
    content,
    render: (event, dialog) => {
      const form = dialog.element.querySelector("form") ?? dialog.element;
      form.addEventListener("input", ev => {
        const { slider, pct } = form.elements;
        if (ev.target === slider) pct.value = slider.value;
        else slider.value = read(form);
        form.querySelector(".stash-sell-preview").textContent = preview(read(form));
      });
    },
    ok: {
      label: game.i18n.localize("CRUCIBLE_PARTY_STASH.SellConfirm"),
      icon: "fa-solid fa-sack-dollar",
      callback: (event, button) => read(button.form)
    },
    rejectClose: false
  });
  return typeof pct === "number" ? pct : null;
}
