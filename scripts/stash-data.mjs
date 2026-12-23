/* ─── Stash Data Layer ───────────────────────────────────────────
 * Data access and mutation for the party stash. No DOM, no UI, no hooks.
 *
 * Stash items are real Items owned by the group actor (since 2.0.0; before that
 * they were copies kept in a flag — see stash-convert.mjs). The currency pool is
 * a flag on the group actor.
 *
 * Every other module in this package imports from here.
 * ──────────────────────────────────────────────────────────────── */

export const MODULE_ID = "crucible-party-stash";

/**
 * Value of the group actor's `format` flag once its stash is stored as real
 * Items. Absent on groups last written by a 1.x version.
 */
export const STASH_FORMAT = 2;

/* ─── Debug logging ───
 * Gated on the client-scoped `debugLogging` setting so it can be toggled
 * live from Module Settings without a reload. Wrapped in try/catch because
 * it may be called before settings are registered or after teardown.
 */
export function _log(...args) {
  try {
    if (!game?.settings?.get(MODULE_ID, "debugLogging")) return;
  } catch { return; }
  console.log(`${MODULE_ID} |`, ...args);
}

/* ─── Stash Mutex ───
 * Per-actor serialized lock to prevent races from concurrent writes
 * (double-click, overlapping async operations, multiple group sheets).
 */
const _stashLocks = new Map();

// For stash-convert.mjs only: everything else goes through _stashTransaction.
export function _withStashLock(groupActor, fn) {
  const key = groupActor.uuid;
  // The chain must always settle so queued operations execute in order.
  let resolve;
  const sentinel = new Promise(r => resolve = r);
  const result = (_stashLocks.get(key) ?? Promise.resolve()).then(fn).finally(() => resolve());
  _stashLocks.set(key, sentinel);
  return result.catch(err => {
    console.error(`${MODULE_ID} | Stash operation failed for ${groupActor.name}:`, err);
    throw err;
  });
}

/* ─── Reading the stash ─── */

/**
 * Whether an item (or item data) is a physical object. Only these belong in a
 * stash; talents, spells, ancestries and so on do not.
 * @param {Item|object} item
 * @returns {boolean}
 */
export function _isPhysical(item) {
  return SYSTEM.ITEM.PHYSICAL_ITEM_TYPES.has(item?.type);
}

/**
 * Every item in a group's stash.
 * @param {Actor} groupActor
 * @returns {Item[]}
 */
export function _stashItems(groupActor) {
  return groupActor.items.filter(_isPhysical);
}

/**
 * Whether a group still has to be converted from the 1.x storage by a GM's
 * client. Until then its stash is read-only, so that nothing a player adds can
 * be mistaken for leftovers. A new group has nothing to convert.
 * @param {Actor} groupActor
 * @returns {boolean}
 */
export function _awaitsConversion(groupActor) {
  if (groupActor.getFlag(MODULE_ID, "format")) return false;
  return !!(groupActor.items.size
    || groupActor.getFlag(MODULE_ID, "stash")?.length
    || groupActor.getFlag(MODULE_ID, "lastSale")?.entries?.length);
}

/**
 * Whether an item type and its properties allow stacking at all. Unlike
 * CrucibleItem#isStackable this ignores the current quantity.
 * @param {Item} item
 * @returns {boolean}
 */
export function _isStackable(item) {
  return !!item.system.properties?.has("stackable") && !item.effects.size;
}

/**
 * Whether two sets of item data are the same thing and could share one stack.
 * The comparison is Crucible's own, so it always agrees with the system about
 * what stacks. Flags count: an item marked by this module (see stash-sale.mjs)
 * never merges with an unmarked one.
 * @param {object} a
 * @param {object} b
 * @returns {boolean}
 */
export function _canStack(a, b) {
  if (a.type !== b.type) return false;
  const [itemA, itemB] = [a, b].map(data => {
    data = foundry.utils.deepClone(data);
    delete data._id;
    // `flags: {scope: {}}` means the same as `flags: {}`.
    for (const [scope, flags] of Object.entries(data.flags ?? {})) {
      if (foundry.utils.isEmpty(flags)) delete data.flags[scope];
    }
    return new Item.implementation(data);
  });
  return itemA.isStackable({ target: itemB });
}

/**
 * Item data ready to be created on another actor: a fresh id, nothing equipped,
 * and none of this module's own markers.
 * @param {Item} item
 * @param {number} quantity
 * @returns {object}
 */
export function _exportItem(item, quantity) {
  const data = game.items.fromCompendium(item, { clearFolder: true, clearOwnership: true });
  delete data.ownership;
  if (data.flags) delete data.flags[MODULE_ID];
  data._id = foundry.utils.randomID();
  data.system.quantity = _isStackable(item) ? quantity : 1;
  if ("equipped" in data.system) data.system.equipped = false;
  if ("dropped" in data.system) data.system.dropped = false;
  return data;
}

/* ─── Changing the stash: the one way in ─────────────────────────
 * Every change to the stash, the currency pool, or any other stash record goes
 * through _stashTransaction. It takes the per-actor lock and hands the callback
 * a StashTransaction to describe the change with. Nothing is written until the
 * callback finishes; if it throws, nothing is written at all.
 *
 * A move between the stash and a character is part of the same transaction: see
 * `alsoApply`, and _commit for how the two sides are kept in step.
 *
 * Deadlock rule: never call _addCurrency / _subtractCurrency / another
 * _stashTransaction for the same actor from inside a transaction callback —
 * use the tx methods instead.
 * ──────────────────────────────────────────────────────────────── */

class StashTransaction {
  #actor;
  /** Working copy of the stash: id → item source data. */
  #items = new Map();
  #created = new Set();
  #requantified = new Set();
  #reflagged = new Set();
  #removed = new Set();
  #currency;
  #currencyChanged = false;
  #actorFlags = {};
  #otherOps = [];

  constructor(groupActor) {
    this.#actor = groupActor;
    for (const item of _stashItems(groupActor)) this.#items.set(item.id, item.toObject());
    this.#currency = _getCurrency(groupActor);
  }

  /* ── Reading (all return copies; edit via the methods below) ── */

  /** Copy of the item data with this id, or null. */
  get(id) {
    const data = this.#items.get(id);
    return data ? foundry.utils.deepClone(data) : null;
  }

  /** Copy of the first item data matching a predicate, or null. */
  find(predicate) {
    return this.filter(predicate)[0] ?? null;
  }

  /** Copies of all item data matching a predicate. */
  filter(predicate) {
    return foundry.utils.deepClone([...this.#items.values()].filter(predicate));
  }

  /** Whether another item fits: {ok, max}. */
  get capacity() {
    return _checkCapacity(this.#items.size);
  }

  /* ── Item changes ── */

  /**
   * Add a new item (no merging, no capacity check). Keeps the data's `_id` if
   * it has a free one, so an item can be put back exactly as it was.
   * @param {object} data
   * @returns {object} copy of the data as added
   */
  add(data) {
    data = foundry.utils.deepClone(data);
    if (!data._id || this.#items.has(data._id)) data._id = foundry.utils.randomID();
    this.#items.set(data._id, data);
    this.#created.add(data._id);
    return this.get(data._id);
  }

  /**
   * Put items into the stash the way a deposit does: merge into a stack of the
   * same thing if there is one, otherwise add a new item.
   * @param {object} data  item data; its system.quantity is how many to add
   * @returns {{data: object, merged: boolean}|null}  null if the stash is full
   */
  deposit(data) {
    const match = this.find(d => _canStack(d, data));
    if (match) {
      this.setQuantity(match._id, match.system.quantity + data.system.quantity);
      return { data: this.get(match._id), merged: true };
    }
    if (!this.capacity.ok) return null;
    return { data: this.add(data), merged: false };
  }

  /**
   * Set an item's quantity. Zero or less removes it.
   * @returns {boolean} whether the item existed
   */
  setQuantity(id, quantity) {
    const data = this.#items.get(id);
    if (!data) return false;
    if (quantity <= 0) return !!this.remove(id);
    data.system.quantity = quantity;
    this.#requantified.add(id);
    return true;
  }

  /** Set one of this module's flags on an item; undefined clears it. */
  setItemFlag(id, key, value) {
    const data = this.#items.get(id);
    if (!data) return false;
    data.flags ??= {};
    const flags = data.flags[MODULE_ID] ??= {};
    if (value === undefined) delete flags[key];
    else flags[key] = value;
    // Leave no empty scope behind: Crucible would see it as a difference and
    // refuse to stack the item with an untouched one.
    if (foundry.utils.isEmpty(flags)) delete data.flags[MODULE_ID];
    this.#reflagged.add(id);
    return true;
  }

  /** Remove an item. @returns {object|null} copy of the removed data */
  remove(id) {
    const data = this.get(id);
    if (!data) return null;
    this.#items.delete(id);
    if (!this.#created.delete(id)) this.#removed.add(id);
    this.#requantified.delete(id);
    this.#reflagged.delete(id);
    return data;
  }

  /* ── Currency ── */

  /** Copy of the pool as a shaped object. */
  get currency() {
    return { ...this.#currency };
  }

  /** Add a shaped amount to the pool. */
  addCurrency(amounts) {
    this.#currency = _sumCurrency(this.#currency, amounts);
    this.#currencyChanged = true;
  }

  /**
   * Take a shaped amount from the pool.
   * @returns {boolean} false (and no change) if the pool can't cover it
   */
  subtractCurrency(amounts) {
    const next = _diffCurrency(this.#currency, amounts);
    if (next === null) return false;
    this.#currency = next;
    this.#currencyChanged = true;
    return true;
  }

  /* ── Everything else ── */

  /** Replace one of this module's flags on the group actor; null clears it. */
  setActorFlag(key, value) {
    this.#actorFlags[key] = value;
  }

  /**
   * Changes to OTHER documents that belong to this transaction (e.g. taking the
   * deposited items off the hero), as built by CrucibleActor#defineBatchOperations.
   */
  alsoApply(operations) {
    this.#otherOps.push(...operations);
  }

  /** @internal All database operations describing this transaction. */
  _buildOperations() {
    const updates = [];
    for (const id of new Set([...this.#requantified, ...this.#reflagged])) {
      if (this.#created.has(id)) continue; // Already part of the created data
      const data = this.#items.get(id);
      const update = { _id: id };
      if (this.#requantified.has(id)) update["system.quantity"] = data.system.quantity;
      if (this.#reflagged.has(id)) {
        const flags = data.flags[MODULE_ID];
        update.flags = { [MODULE_ID]: flags ? _replace(flags) : _del };
      }
      updates.push(update);
    }

    const flags = {};
    if (this.#currencyChanged) flags.currency = this.#currency;
    for (const [key, value] of Object.entries(this.#actorFlags)) {
      flags[key] = value === null ? _del : _replace(value);
    }
    const ops = this.#actor.defineBatchOperations({}, {
      createItems: {
        changes: [...this.#created].map(id => this.#items.get(id)),
        options: { keepId: true, keepEmbeddedIds: true }
      },
      updateItems: updates,
      deleteItems: [...this.#removed]
    });

    // First write to a new group: note that its stash holds real Items.
    if ((ops.length || !foundry.utils.isEmpty(flags)) && !this.#actor.getFlag(MODULE_ID, "format")) {
      flags.format = STASH_FORMAT;
    }
    if (!foundry.utils.isEmpty(flags)) {
      ops.push(...this.#actor.defineBatchOperations({ flags: { [MODULE_ID]: flags } }, {}));
    }
    return [...ops, ...this.#otherOps];
  }
}

/**
 * Change the stash. The callback gets a StashTransaction; whatever it describes
 * is written after it returns. Its return value is passed back.
 * @template T
 * @param {Actor} groupActor
 * @param {(tx: StashTransaction) => T|Promise<T>} fn
 * @returns {Promise<T>}
 */
export function _stashTransaction(groupActor, fn) {
  return _withStashLock(groupActor, async () => {
    if (_awaitsConversion(groupActor)) throw new Error("This stash has not been converted by a GM yet.");
    const tx = new StashTransaction(groupActor);
    const result = await fn(tx);
    await _commit(tx._buildOperations());
    return result;
  });
}

/**
 * Write a transaction, one operation at a time, undoing the earlier ones if a
 * later one is refused.
 *
 * New items are created before anything is deleted, so nothing can get lost on
 * the way. Deleting is what settles it when two people grab the same item at
 * once: the server deletes an item only once, and refuses the slower one. Stack
 * sizes come after that, so whoever loses never touches a stack.
 *
 * Not one `modifyBatch`, because that skips a refused operation, carries on with
 * the rest, and doesn't tell the caller.
 * @param {object[]} operations  as built by CrucibleActor#defineBatchOperations
 */
async function _commit(operations) {
  const undo = [];
  try {
    for (const op of operations.toSorted((a, b) => _commitOrder(a) - _commitOrder(b))) await _write(op, undo);
  } catch (err) {
    for (const op of undo.reverse()) await _write(op, []);
    throw err;
  }
}

/** Create, delete, grow stacks, shrink stacks, then the group's own records (coins, last sale). */
function _commitOrder({ action, documentName, updates, parent }) {
  if (documentName === "Actor") return 4;
  if (action === "create") return 0;
  if (action === "delete") return 1;
  const onlyAdds = updates.every(u => u["system.quantity"] > parent.items.get(u._id)?.system.quantity);
  return onlyAdds ? 2 : 3;
}

/**
 * Perform one operation and note how to undo it. Throws if any part of it was
 * refused, whether by the server or by a hook on this client.
 */
async function _write({ action, documentName, data, updates, ids, ...options }, undo) {
  const cls = getDocumentClass(documentName);
  const { parent } = options;
  const refuse = names => { throw new Error(`Refused to ${action} ${documentName}: ${names.join(", ")}`); };

  if (action === "create") {
    const wanted = data.map(d => d.name);
    const created = await cls.createDocuments(data, options);
    if (created.length) undo.push({ action: "delete", documentName, parent, ids: created.map(d => d.id) });
    if (created.length < wanted.length) refuse(wanted);
  }

  else if (action === "delete") {
    const wanted = [...ids];
    const before = new Map(wanted.map(id => [id, parent.getEmbeddedDocument(documentName, id)?.toObject()]));
    const deleted = await cls.deleteDocuments(ids, options);
    if (deleted.length) undo.push({
      action: "create", documentName, parent, data: deleted.map(d => before.get(d.id)), keepId: true, keepEmbeddedIds: true
    });
    if (deleted.length < wanted.length) refuse(wanted.map(id => before.get(id)?.name ?? id));
  }

  else {
    const quantities = updates.filter(u => "system.quantity" in u).map(u => ({ id: u._id, to: u["system.quantity"] }));
    const before = quantities.map(({ id }) => ({ _id: id, "system.quantity": parent.items.get(id)?.system.quantity }));
    await cls.updateDocuments(updates, options);
    if (before.length) undo.push({ action: "update", documentName, parent, updates: before });
    const unchanged = quantities.filter(({ id, to }) => parent.items.get(id)?.system.quantity !== to);
    if (unchanged.length) refuse(unchanged.map(({ id }) => parent.items.get(id)?.name ?? id));
  }
}
function _checkCapacity(count) {
  const max = game.settings.get(MODULE_ID, "stashCapacity");
  return { ok: max === 0 || count < max, max };
}

/**
 * Whether the current user meets the minimum role to see and use the stash.
 * GMs always pass.
 * @returns {boolean}
 */
export function canUseStash() {
  if (game.user.isGM) return true;
  const minRole = game.settings.get(MODULE_ID, "minRole");
  return game.user.role >= minRole;
}

/* ─── Currency Pool ───
 * The party currency pool is stored as a shaped object {pp, gp, sp, cp}
 * (zero-filled, all keys present). A world setting (shapedCurrency) selects
 * the pool's semantics:
 *
 *   shaped   (default) — a literal pile of coins. Each denomination is
 *             tracked and spent separately; no automatic conversion. A pool
 *             of 10pp cannot pay a 5gp cost until the GM exchanges.
 *   shapeless           — an abstract purse. The pool is summed to base
 *             units and displayed via greedy allocation, matching how
 *             CrucibleActor stores character currency. Any denomination
 *             can satisfy any amount.
 *
 * Pools written by v1.5.0 (a plain integer) are migrated to shaped form on
 * first read via allocateCurrency.
 */

/** Zero-filled shaped pool in configured denomination order (largest first). */
function _emptyShape() {
  const shape = {};
  for (const key of Object.keys(crucible?.CONFIG?.currency ?? {})) shape[key] = 0;
  return shape;
}

/** Normalize any stored pool value into a zero-filled shaped object. */
export function _normalizeShape(raw) {
  const shape = _emptyShape();
  if (Number.isFinite(raw)) {
    // v1.5.0 integer pool — migrate via greedy allocation
    const allocated = crucible.api.documents.CrucibleActor.allocateCurrency(Math.max(Math.trunc(raw), 0));
    for (const key of Object.keys(shape)) shape[key] = allocated[key] ?? 0;
    return shape;
  }
  if (raw && typeof raw === "object") {
    for (const key of Object.keys(shape)) {
      const v = raw[key];
      shape[key] = Number.isFinite(v) ? Math.max(Math.trunc(v), 0) : 0;
    }
  }
  return shape;
}

/** Sum a shaped object into base currency units. */
function _shapeToBase(shape) {
  const cfg = crucible?.CONFIG?.currency ?? {};
  let total = 0;
  for (const [key, count] of Object.entries(shape)) {
    total += (count ?? 0) * (cfg[key]?.multiplier ?? 0);
  }
  return total;
}

/** Whether the pool operates in shaped (per-denomination) mode. */
export function _isShapedCurrency() {
  return game.settings.get(MODULE_ID, "shapedCurrency");
}

/**
 * Read the party currency pool as a zero-filled shaped object.
 * @param {Actor} groupActor
 * @returns {Record<string, number>} {pp, gp, sp, cp} (keys follow crucible.CONFIG.currency)
 */
export function _getCurrency(groupActor) {
  return _normalizeShape(groupActor.getFlag(MODULE_ID, "currency"));
}

/**
 * Add a shaped amount to a pool, WITHOUT taking the stash lock. Pure: reads no
 * actor and writes nothing. In shapeless mode the amounts are summed to base
 * units and re-allocated greedily (matching v1.5.0 behavior); in shaped mode
 * each denomination is added separately.
 *
 * StashTransaction#addCurrency builds on this.
 * @param {Record<string, number>} current
 * @param {Record<string, number>} add
 * @returns {Record<string, number>} the new pool
 */
export function _sumCurrency(current, add) {
  const base = _normalizeShape(current);
  const inc = _normalizeShape(add);
  if (_isShapedCurrency()) {
    for (const key of Object.keys(base)) base[key] += inc[key] ?? 0;
    return base;
  }
  const total = _shapeToBase(base) + _shapeToBase(inc);
  return _normalizeShape(crucible.api.documents.CrucibleActor.allocateCurrency(Math.max(total, 0)));
}

/**
 * Subtract a shaped amount from a pool, WITHOUT taking the stash lock. Pure.
 * In shaped mode the subtraction is per-denomination and fails (returns null)
 * if any denomination is insufficient. In shapeless mode the amounts are summed
 * and compared against the pool's base-unit total.
 * @param {Record<string, number>} current
 * @param {Record<string, number>} sub
 * @returns {Record<string, number>|null} the new pool, or null if insufficient
 */
export function _diffCurrency(current, sub) {
  const base = _normalizeShape(current);
  const dec = _normalizeShape(sub);
  if (_isShapedCurrency()) {
    for (const key of Object.keys(base)) {
      if (base[key] < (dec[key] ?? 0)) return null;
    }
    for (const key of Object.keys(base)) base[key] -= (dec[key] ?? 0);
    return base;
  }
  const total = _shapeToBase(base) - _shapeToBase(dec);
  if (total < 0) return null;
  return _normalizeShape(crucible.api.documents.CrucibleActor.allocateCurrency(total));
}

/**
 * Add a shaped amount to the pool.
 * @param {Actor} groupActor
 * @param {Record<string, number>} amounts  per-denomination counts to add
 */
export async function _addCurrency(groupActor, amounts) {
  return _stashTransaction(groupActor, tx => {
    tx.addCurrency(amounts);
    return tx.currency;
  });
}

/**
 * Subtract a shaped amount from the pool.
 * @param {Actor} groupActor
 * @param {Record<string, number>} amounts  per-denomination counts to remove
 * @returns {Promise<Record<string, number>|null>} the new pool, or null if insufficient
 */
export async function _subtractCurrency(groupActor, amounts) {
  return _stashTransaction(groupActor, tx => {
    if (!tx.subtractCurrency(amounts)) return null;
    return tx.currency;
  });
}

/**
 * Resolve the value of an item into display strings. Crucible has already
 * scaled `system.price` for quality, enchantment and damage.
 *
 * The template composes the row tag from the parts:
 *   qty 1  -> "1gp"
 *   qty 5  -> "5gp (5 × 1gp)"
 *
 * @param {Item} item
 * @returns {{unit: number, qty: number, total: number, showQty: boolean, unitLabel: string, totalLabel: string}}
 */
export function _itemValueInfo(item) {
  const unit = Math.max(Math.trunc(item.system.price) || 0, 0);
  const qty = item.system.quantity;
  const total = unit * qty;
  return {
    unit, qty, total,
    showQty: qty !== 1,
    unitLabel: _formatCurrency(unit),
    totalLabel: _formatCurrency(total)
  };
}

/**
 * Format a shaped pool/amount for display. Shaped mode shows each
 * denomination as stored (omitting zeros); shapeless mode shows the greedy
 * allocation of the base-unit total.
 * @param {Record<string, number>|number} amount  shaped object or base-unit total
 * @returns {string}
 */
export function _formatCurrency(amount) {
  const cfg = crucible?.CONFIG?.currency;
  if (!cfg) return String(amount);
  const shape = (typeof amount === "object" && amount !== null)
    ? _normalizeShape(amount)
    : _normalizeShape(crucible.api.documents.CrucibleActor.allocateCurrency(Math.max(Math.trunc(amount), 0)));
  const parts = [];
  for (const [key, denom] of Object.entries(cfg).toSorted((a, b) => b[1].multiplier - a[1].multiplier)) {
    const count = shape[key] ?? 0;
    if (count) parts.push(`${count}${game.i18n.localize(denom.abbreviation)}`);
  }
  return parts.join(" ") || "0";
}

/**
 * Resolve the group actor's member list to an array of Actor instances.
 * Crucible's group member schema uses `actorId` as the reference field;
 * `memberArray.actors` is a runtime Set of resolved Actor instances
 * (populated by the system), falling back to raw array iteration.
 * @param {Actor} groupActor
 * @returns {Actor[]}
 */
export function _resolveGroupMembers(groupActor) {
  const memberArray = groupActor.system.members ?? [];
  _log("_resolveGroupMembers: raw", {
    isArray: Array.isArray(memberArray),
    hasActorsProp: !!memberArray.actors,
    actorsSize: memberArray.actors?.size ?? null,
    length: memberArray.length ?? null,
    raw: memberArray
  });

  let resolved;
  if (memberArray.actors) {
    resolved = Array.from(memberArray.actors);
  } else {
    resolved = Array.from(memberArray)
      .map(m => game.actors.get(m.actorId ?? m.id))
      .filter(Boolean);
  }

  _log("_resolveGroupMembers: resolved", resolved.map(a => ({
    id: a.id,
    name: a.name,
    owner: a.testUserPermission(game.user, "OWNER")
  })));
  return resolved;
}
