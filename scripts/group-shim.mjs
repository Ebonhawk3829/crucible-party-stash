/* ─── Group Actor Stand-Ins ──────────────────────────────────────
 * Crucible's weapon and armor code reads two things from whichever actor owns
 * the item: `system.equipment` (weapons) and `system.abilities` (armor). Heroes
 * and adversaries have both; group actors were never meant to hold items and
 * have neither, so a weapon or armor on a group throws while preparing.
 *
 * We give the group data model harmless read-only stand-ins ("nothing equipped",
 * "dexterity 0"). They are getters on the class, not schema fields: nothing is
 * saved to the actor, and items hold exactly the same data as they would
 * outside a group.
 *
 * If Crucible ever adds either of these to its group model, ours steps aside.
 * ──────────────────────────────────────────────────────────────── */

const STAND_INS = {
  equipment: () => ({ weapons: {} }),
  abilities: () => ({ dexterity: { value: 0 } })
};

/**
 * Must run after Crucible has registered its data models (`init`) and before
 * the world's actors are prepared (just before `setup`).
 */
export function _installGroupStandIns() {
  const model = CONFIG.Actor.dataModels.group;
  if (!model) return;
  for (const [key, create] of Object.entries(STAND_INS)) {
    if ((key in model.prototype) || model.schema?.has(key)) continue;
    Object.defineProperty(model.prototype, key, { configurable: true, get: create });
  }
}
