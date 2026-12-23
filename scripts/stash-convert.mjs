/* ─── Converting 1.x Stashes ─────────────────────────────────────
 * Up to 1.9 a stash was a list of item copies in a flag on the group actor:
 *
 *   flags.crucible-party-stash.stash = [{...item data, _stashId, _stashForSale}]
 *
 * Since 2.0.0 the items are real Items on the group. This turns the old list
 * into Items, once per group, on the active GM's client.
 *
 * Order matters: the Items are created and checked first, and only then is the
 * old list removed. An old entry's `_stashId` becomes the new Item's id, so a
 * run that was cut short halfway can simply run again: what already made it
 * across is recognised and not created twice. An entry that can't be converted
 * stays in the old list, is reported, and is tried again on the next load.
 * ──────────────────────────────────────────────────────────────── */

import {
  MODULE_ID, STASH_FORMAT, _awaitsConversion, _isPhysical, _log, _stashItems, _withStashLock
} from "./stash-data.mjs";
import { _withPile } from "./stash-sale.mjs"; // SELL PILE

/**
 * The part of a 1.x stash that has not been converted (yet). Something without
 * a name and type is not an item; 1.x never showed those either.
 */
export function _oldEntries(groupActor) {
  const raw = groupActor.getFlag(MODULE_ID, "stash");
  return Array.isArray(raw) ? raw.filter(e => e?.name && e.type) : [];
}

/**
 * Convert every group that needs it and tell the GMs about anything they should
 * look at. Call on the active GM's client only, after Crucible has finished its
 * own migrations.
 * @param {Actor[]} [groups]
 */
export async function _convertStashes(groups = game.actors.filter(a => a.type === "group")) {
  groups = groups.filter(g => _awaitsConversion(g) || _oldEntries(g).length);
  let converted = 0;
  for (const group of groups) {
    try {
      const report = await _withStashLock(group, () => _convertGroup(group));
      _log("converted", group.name, report);
      converted += report.converted;
      await _reportToGMs(group, report);
    } catch (err) {
      console.error(`${MODULE_ID} | Converting the stash of "${group.name}" failed. Its old data is untouched.`, err);
      ui.notifications.error(game.i18n.format("CRUCIBLE_PARTY_STASH.ConvertFailed", { group: group.name }), { permanent: true });
    }
  }
  if (converted) {
    ui.notifications.info(game.i18n.format("CRUCIBLE_PARTY_STASH.ConvertDone", { count: converted }));
  }
}

/**
 * @param {Actor} group
 * @returns {Promise<{converted: number, hidden: Item[], moved: Item[], failed: object[]}>}
 */
async function _convertGroup(group) {
  const entries = _oldEntries(group);
  const firstRun = _awaitsConversion(group);
  const stashIds = new Set(entries.map(e => e._stashId));

  // Items on the group that the stash never knew about. Dropping an item on the
  // sheet outside the Stash tab used to leave a copy there that nothing showed.
  const hidden = firstRun ? _stashItems(group).filter(i => !stashIds.has(i.id)) : [];

  // Turn every entry into item data, setting aside what won't convert.
  const physical = [];
  const other = [];
  const failed = [];
  const upstream = _needsResync() ? new Map() : null;
  const usedIds = new Set(hidden.map(i => i.id));
  for (const entry of entries) {
    try {
      const data = _fromOldEntry(upstream ? await _resync(entry, upstream) : entry);
      if (!data._id || usedIds.has(data._id)) data._id = foundry.utils.randomID();
      usedIds.add(data._id);
      new Item.implementation(data); // Throws if the data is invalid
      (_isPhysical(data) ? physical : other).push({ entry, data });
    } catch (err) {
      console.error(`${MODULE_ID} | Can't convert this stash entry:`, entry, err);
      failed.push(entry);
    }
  }

  // Create, then check that each one really is there with the right quantity.
  await _create(physical, group.items, { parent: group });
  for (const { entry, data } of physical) {
    if (group.items.get(data._id)?.system.quantity !== data.system.quantity) failed.push(entry);
  }

  // The stash is for physical items only. Older versions let talents and the
  // like in; those move to the Items sidebar.
  const moved = [];
  if (other.length) {
    const folder = await _otherItemsFolder();
    for (const { data } of other) data.folder = folder.id;
    await _create(other, game.items);
    for (const { entry, data } of other) {
      const item = game.items.get(data._id);
      if (item) moved.push(item);
      else failed.push(entry);
    }
  }

  // A retry which got nowhere: leave it be, and don't tell the GMs again. The
  // stash tab keeps showing them a notice.
  if (!firstRun && (failed.length === entries.length)) return { converted: 0, hidden, moved, failed: [] };

  // Everything is safely across: drop the old list, keeping only failures.
  const flags = { format: STASH_FORMAT, stash: failed.length ? _replace(failed) : _del };
  const sale = group.getFlag(MODULE_ID, "lastSale"); // SELL PILE
  if (sale?.entries?.some(e => e._stashId)) {
    flags.lastSale = _replace({ ...sale, entries: sale.entries.map(_fromOldEntry) });
  }
  await group.update({ flags: { [MODULE_ID]: flags } });

  return { converted: entries.length - failed.length - moved.length, hidden, moved, failed };
}

async function _create(list, collection, options = {}) {
  const data = list.map(e => e.data).filter(d => !collection.has(d._id));
  if (data.length) await Item.implementation.createDocuments(data, { ...options, keepId: true, keepEmbeddedIds: true });
}

/** Item data for a 1.x stash entry. */
function _fromOldEntry(entry) {
  let { _stashId, _stashForSale, ownership, folder, sort, ...data } = foundry.utils.deepClone(entry);
  data._id = _stashId;
  if (_isPhysical(data)) {
    const stackable = data.system.properties?.includes("stackable") && !data.effects?.length;
    data.system.quantity = stackable ? Math.max(Math.trunc(data.system.quantity ?? 1), 1) : 1;
    data.system.equipped = false;
    if (data.system.dropped) data.system.dropped = false;
    data = _withPile(data, _stashForSale === true); // SELL PILE
  }
  return data;
}

async function _otherItemsFolder() {
  const name = game.i18n.localize("CRUCIBLE_PARTY_STASH.OtherItemsFolder");
  return game.folders.find(f => (f.type === "Item") && (f.name === name))
    ?? Folder.implementation.create({ name, type: "Item" });
}

/** Whisper the GMs, but only if there is something for them to look at. */
async function _reportToGMs(group, { hidden, moved, failed }) {
  const list = (key, lines) => lines.length
    ? `<p>${game.i18n.format(`CRUCIBLE_PARTY_STASH.${key}`, { count: lines.length })}</p><ul>${lines.map(l => `<li>${l}</li>`).join("")}</ul>`
    : "";
  const link = item => `@UUID[${item.uuid}]${(item.system.quantity > 1) ? ` ×${item.system.quantity}` : ""}`;
  const content = list("ConvertHidden", hidden.map(link))
    + list("ConvertMoved", moved.map(link))
    + list("ConvertLeftBehind", failed.map(e => foundry.utils.escapeHTML(String(e.name ?? "?"))));
  if (!content) return;
  await ChatMessage.implementation.create({
    speaker: { alias: game.i18n.localize("CRUCIBLE_PARTY_STASH.ModuleName") },
    whisper: game.users.filter(u => u.isGM).map(u => u.id),
    content: `<h4>@UUID[${group.uuid}]</h4>${content}`
  });
}

/* ─── Catching up with the compendium ────────────────────────────
 * Crucible keeps real Items up to date itself. It never knew about the old
 * copies, so 1.x refreshed those after each system update and noted that in the
 * `completedMigrations` setting. A world that comes straight from an older
 * module version may have missed some of those, so catch up while converting. */

const OLD_RESYNCS = ["0.11.0", "0.11.1", "0.11.2", "0.11.3", "0.12.0"];

function _needsResync() {
  const done = game.settings.get(MODULE_ID, "completedMigrations") ?? [];
  return OLD_RESYNCS.some(version => !done.includes(`resync-compendium-${version}`)
    && !foundry.utils.isNewerVersion(version, game.system.version));
}

/**
 * An entry's data refreshed from its compendium source, keeping what is the
 * player's own. Entries without a source (hand-made items) are returned as-is.
 * An item that goes by another name than its source (enchanted, better quality,
 * or a named piece of loot) also keeps its name, image and description.
 */
async function _resync(entry, cache) {
  const uuid = entry._stats?.compendiumSource;
  // Creatures' items can name another creature's item here: not a source to trust.
  if (!uuid?.startsWith("Compendium.")) return entry;
  if (!cache.has(uuid)) cache.set(uuid, await fromUuid(uuid).catch(() => null));
  const source = cache.get(uuid);
  if (!(source instanceof Item) || (source.type !== entry.type)) return entry;

  const { name, img, system } = source.toObject();
  const keep = [...(source.system.constructor.STATEFUL_FIELDS ?? []), "quantity", "quality", "enchantment", "slot", "loaded", "uses"];
  for (const field of keep) {
    if (entry.system?.[field] !== undefined) system[field] = entry.system[field];
  }
  if (entry.name !== name) {
    system.description = entry.system?.description ?? system.description;
    return { ...entry, system };
  }
  return { ...entry, img, system };
}
