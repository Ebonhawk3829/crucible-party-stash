/* ─── Shared Dialogs ─────────────────────────────────────────────
 * Small prompts used by more than one part of the module. All of them resolve
 * to null when the user backs out.
 * ──────────────────────────────────────────────────────────────── */

import { MODULE_ID, _log } from "./stash-data.mjs";

/**
 * Prompt the user for a quantity between 1 and max inclusive.
 *
 * NOTE: Uses document.getElementById() to retrieve the input from
 * the dialog callback. This works because DialogV2 renders into the
 * main document body. If Foundry ever moves dialogs to a detached
 * window or shadow DOM, switch to `button.form?.elements`.
 *
 * @param {string} label - i18n key for the field label
 * @param {number} max
 * @param {string} title - dialog window title
 * @param {number} [initial=1]
 * @param {string} [okLabel] - confirm button label; defaults to a generic Confirm.
 *   This dialog is shared by the stash, take, and edit-quantity flows, so the
 *   button text must reflect the caller's action rather than a hardcoded one.
 * @returns {Promise<number|null>}
 */
export async function _promptQuantity(label, max, title, initial = 1, okLabel) {
  if (max <= 1) return 1;

  // Unique ID per dialog instance to find the input regardless of DOM structure
  const qtyId = `stash-qty-${foundry.utils.randomID()}`;
  const contentHTML = `<div class="stash-dialog-content">
    <div class="form-group">
      <label>${label}</label>
      <div class="form-fields">
        <input id="${qtyId}" type="number" name="quantity" min="1" max="${max}" value="${Math.clamp(initial, 1, max)}" autofocus>
      </div>
    </div>
  </div>`;

  try {
    const qty = await foundry.applications.api.DialogV2.prompt({
      window: { title, icon: "fa-solid fa-cubes" },
      content: contentHTML,
      ok: {
        label: okLabel ?? game.i18n.localize("CRUCIBLE_PARTY_STASH.Confirm"),
        icon: "fa-solid fa-check",
        callback: (event, button) => {
          const input = document.getElementById(qtyId);
          const val = input ? Number(input.value) : null;
          if (!val || val < 1 || val > max) return null;
          return val;
        }
      },
      rejectClose: false
    });
    return typeof qty === "number" ? qty : null;
  } catch (err) {
    console.error(`${MODULE_ID} | _promptQuantity error:`, err);
    return null;
  }
}

/* ─── Recipient picker dialog ─── */

export async function _pickRecipient(choices, title, okLabel) {
  _log("_pickRecipient: opening", { title, choices });
  const recipId = `stash-recip-${foundry.utils.randomID()}`;
  const contentHTML = `<div class="stash-dialog-content">
    <div class="form-group">
      <label>${game.i18n.localize("CRUCIBLE_PARTY_STASH.Recipient")}</label>
      <div class="form-fields">
        <select id="${recipId}" name="recipient">
          ${Object.entries(choices).map(([k, v]) => `<option value="${k}">${v}</option>`).join("")}
        </select>
      </div>
    </div>
  </div>`;

  try {
    const picked = await foundry.applications.api.DialogV2.prompt({
      window: {
        title: title ?? game.i18n.localize("CRUCIBLE_PARTY_STASH.GiveItem"),
        icon: "fa-solid fa-hand-holding"
      },
      content: contentHTML,
      ok: {
        label: okLabel ?? game.i18n.localize("CRUCIBLE_PARTY_STASH.Give"),
        icon: "fa-solid fa-check",
        callback: (event, button) => {
          const select = document.getElementById(recipId);
          return select?.value || null;
        }
      },
      rejectClose: false
    });
    _log("_pickRecipient: result", picked);
    return picked;
  } catch (err) {
    console.error(`${MODULE_ID} | _pickRecipient error:`, err);
    _log("_pickRecipient: THREW — dialog never returned a value", err);
    return null;
  }
}
