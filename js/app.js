import {
  subscribeToCategories,
  subscribeToItems,
  addCategory,
  updateCategory,
  deleteCategoryCascade,
  updateCategoriesOrder,
  addItem,
  updateItem,
  updateItemTripQuantity,
  deleteItem,
  setItemSelected,
  updateItemsOrder,
  bulkSetSelection
} from "./db.js";

import {
  UNIT_OPTIONS,
  normalizeUnitName,
  resolveBaseRate,
  calculateTripPricing,
  formatBaseRateLabel,
  formatQuantityNumber,
  roundCurrency
} from "./pricing.js";

import { renderAndPrintChecklist } from "./print-engine.js";

// Global In-Memory State
let categories = [];
let items = [];
let categorySortModes = {}; // { [categoryId]: 'manual' | 'asc' | 'desc' }
let searchQuery = "";
let isPriceBlurred = false;
let undoTimer = null;
let lastClearedItems = [];

// Inline editing drafts & debounce timers (keeps cursor stable & avoids Firestore spam)
const pendingInlineDrafts = new Map(); // itemId -> { quantity, unit }
const inlineSaveTimers = new Map();    // itemId -> timeoutId
let pendingRenderAfterInlineBlur = false;

// Drag and Drop State
let draggedCategoryIndex = null;
let draggedItemInfo = null; // { categoryId, itemIndex }

// Pending Deletion Action for Confirmation Modal
let pendingConfirmAction = null;

// Add / Edit Item Modal Interactive State
const itemModalState = {
  isEditing: false,
  savedBaseNewPrice: 0,
  originalBaseOldPrice: 0,
  tripSyncedWithBase: true,
  userTouchedOldBasePrice: false
};

// Initialize App
document.addEventListener("DOMContentLoaded", () => {
  initServiceWorker();
  initNetworkListeners();
  initEventListeners();
  initDataSubscriptions();
});

/* -----------------------------------------------------------
   Service Worker & Offline Status
----------------------------------------------------------- */
function initServiceWorker() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker
      .register("./sw.js")
      .then((reg) => {
        console.log("Service Worker registered with scope:", reg.scope);
      })
      .catch((err) => {
        console.warn("Service Worker registration failed:", err);
      });
  }
}

function initNetworkListeners() {
  const banner = document.getElementById("offline-banner");
  const statusText = document.getElementById("sync-status-text");
  const statusBadge = document.getElementById("sync-status");

  function updateStatus() {
    const isOnline = navigator.onLine;
    if (isOnline) {
      banner.classList.remove("visible");
      statusText.textContent = "Cloud Synced";
      statusBadge.style.background = "var(--primary-light)";
      statusBadge.style.color = "#2dd4bf";
      statusBadge.style.borderColor = "var(--primary-border)";
    } else {
      banner.classList.add("visible");
      statusText.textContent = "Offline Mode (Local)";
      statusBadge.style.background = "var(--amber-light)";
      statusBadge.style.color = "var(--amber)";
      statusBadge.style.borderColor = "rgba(245, 158, 11, 0.3)";
    }
  }

  window.addEventListener("online", updateStatus);
  window.addEventListener("offline", updateStatus);
  updateStatus();
}

/* -----------------------------------------------------------
   Firestore Subscriptions
----------------------------------------------------------- */
function initDataSubscriptions() {
  subscribeToCategories(
    (newCategories) => {
      categories = newCategories;
      if (document.activeElement?.dataset?.action === "inline-qty") {
        pendingRenderAfterInlineBlur = true;
        updateCounters();
        return;
      }
      renderApp();
    },
    (err) => console.error("Error subscribing to categories:", err)
  );

  subscribeToItems(
    (newItems) => {
      items = newItems;
      if (document.activeElement?.dataset?.action === "inline-qty") {
        pendingRenderAfterInlineBlur = true;
        updateCounters();
        return;
      }
      renderApp();
    },
    (err) => console.error("Error subscribing to items:", err)
  );
}

/* -----------------------------------------------------------
   Event Listeners Setup
----------------------------------------------------------- */
function initEventListeners() {
  // Add Category Button
  document.getElementById("btn-add-category").addEventListener("click", () => openCategoryModal());
  document.getElementById("btn-empty-add-category").addEventListener("click", () => openCategoryModal());

  // Add Item Button
  document.getElementById("btn-add-item").addEventListener("click", () => openItemModal());

  // Print Checklist Button
  document.getElementById("btn-print-checklist").addEventListener("click", async () => {
    await flushPendingInlineSaves();
    const effectiveItems = items.map(getEffectiveItemState);
    renderAndPrintChecklist(categories, effectiveItems, categorySortModes);
  });

  // Search Bar
  const searchInput = document.getElementById("search-input");
  const clearSearchBtn = document.getElementById("clear-search");

  searchInput.addEventListener("input", (e) => {
    searchQuery = e.target.value.trim().toLowerCase();
    clearSearchBtn.style.display = searchQuery ? "block" : "none";
    renderApp();
  });

  clearSearchBtn.addEventListener("click", () => {
    searchInput.value = "";
    searchQuery = "";
    clearSearchBtn.style.display = "none";
    renderApp();
  });

  // Clear All Selection with Undo
  document.getElementById("btn-clear-selection").addEventListener("click", handleClearAllSelection);

  // Discreet Total Visibility Toggle
  document.getElementById("toggle-privacy-btn").addEventListener("click", togglePricePrivacy);

  // Category Form Submit
  document.getElementById("category-form").addEventListener("submit", handleCategoryFormSubmit);
  document.getElementById("btn-close-category-modal").addEventListener("click", closeCategoryModal);
  document.getElementById("btn-cancel-category").addEventListener("click", closeCategoryModal);

  // Item Form Submit & Interactive Modal Inputs
  document.getElementById("item-form").addEventListener("submit", handleItemFormSubmit);
  document.getElementById("btn-close-item-modal").addEventListener("click", closeItemModal);
  document.getElementById("btn-cancel-item").addEventListener("click", closeItemModal);
  initItemModalInteractiveListeners();

  // Confirmation Modal
  document.getElementById("btn-confirm-action").addEventListener("click", () => {
    if (typeof pendingConfirmAction === "function") {
      pendingConfirmAction();
    }
    closeConfirmModal();
  });
  document.getElementById("btn-confirm-cancel").addEventListener("click", closeConfirmModal);
  document.getElementById("btn-close-confirm-modal").addEventListener("click", closeConfirmModal);

  // Close modals on overlay click
  document.querySelectorAll(".modal-overlay").forEach((overlay) => {
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) {
        overlay.classList.remove("open");
      }
    });
  });
}

function initItemModalInteractiveListeners() {
  const baseQtyEl = document.getElementById("item-base-quantity");
  const baseUnitEl = document.getElementById("item-base-unit");
  const baseNewPriceEl = document.getElementById("item-base-new-price");
  const baseOldPriceEl = document.getElementById("item-base-old-price");
  const rollCheckbox = document.getElementById("item-roll-old-price");

  const buyQtyEl = document.getElementById("item-quantity");
  const buyUnitEl = document.getElementById("item-unit");
  const syncBtn = document.getElementById("btn-sync-trip-to-base");

  const manualOverrideCheckbox = document.getElementById("item-manual-override");
  const manualNewPriceEl = document.getElementById("item-manual-new-price");
  const manualOldPriceEl = document.getElementById("item-manual-old-price");

  const onBaseChange = () => {
    if (itemModalState.tripSyncedWithBase) {
      buyQtyEl.value = baseQtyEl.value;
      buyUnitEl.value = baseUnitEl.value;
    }
    updateModalPreview();
  };

  baseQtyEl.addEventListener("input", onBaseChange);
  baseUnitEl.addEventListener("change", onBaseChange);

  baseNewPriceEl.addEventListener("input", () => {
    if (itemModalState.isEditing && itemModalState.savedBaseNewPrice > 0) {
      const enteredPrice = roundCurrency(baseNewPriceEl.value || 0);
      const changed = enteredPrice !== itemModalState.savedBaseNewPrice;
      const rollWrapper = document.getElementById("roll-old-price-wrapper");
      const rollLabel = document.getElementById("roll-old-price-label");

      if (changed) {
        rollWrapper.style.display = "flex";
        rollLabel.textContent = `Move previous rate (₹${itemModalState.savedBaseNewPrice.toFixed(2)}) to Old Base Price`;
        if (!itemModalState.userTouchedOldBasePrice) {
          rollCheckbox.checked = true;
          baseOldPriceEl.value = itemModalState.savedBaseNewPrice.toFixed(2);
        }
      } else {
        rollWrapper.style.display = "none";
        rollCheckbox.checked = false;
        if (!itemModalState.userTouchedOldBasePrice) {
          baseOldPriceEl.value = itemModalState.originalBaseOldPrice > 0
            ? itemModalState.originalBaseOldPrice
            : "";
        }
      }
    }
    updateModalPreview();
  });

  baseOldPriceEl.addEventListener("input", () => {
    itemModalState.userTouchedOldBasePrice = true;
    if (rollCheckbox.checked) {
      rollCheckbox.checked = false;
    }
    updateModalPreview();
  });

  rollCheckbox.addEventListener("change", () => {
    if (rollCheckbox.checked) {
      baseOldPriceEl.value = itemModalState.savedBaseNewPrice.toFixed(2);
      itemModalState.userTouchedOldBasePrice = false;
    } else {
      baseOldPriceEl.value = itemModalState.originalBaseOldPrice > 0
        ? itemModalState.originalBaseOldPrice
        : "";
    }
    updateModalPreview();
  });

  const onTripManualEdit = () => {
    itemModalState.tripSyncedWithBase = false;
    updateModalPreview();
  };

  buyQtyEl.addEventListener("input", onTripManualEdit);
  buyUnitEl.addEventListener("change", onTripManualEdit);

  syncBtn.addEventListener("click", () => {
    itemModalState.tripSyncedWithBase = true;
    buyQtyEl.value = baseQtyEl.value || "1";
    buyUnitEl.value = baseUnitEl.value;
    manualOverrideCheckbox.checked = false;
    updateModalPreview();
  });

  manualOverrideCheckbox.addEventListener("change", updateModalPreview);
  manualNewPriceEl.addEventListener("input", updateModalPreview);
  manualOldPriceEl.addEventListener("input", updateModalPreview);
}

/* -----------------------------------------------------------
   Effective State Helpers (Merges Pending Inline Drafts)
----------------------------------------------------------- */
function getEffectiveItemState(item) {
  const draft = pendingInlineDrafts.get(item.id);
  if (!draft) return item;
  return {
    ...item,
    quantity: draft.quantity,
    unit: draft.unit,
    manualPriceOverride: false
  };
}

function buildUnitOptionsHtml(selectedUnit) {
  const rawUnit = String(selectedUnit || "Nos").trim();
  const normalized = normalizeUnitName(rawUnit);
  const matchedStandard = UNIT_OPTIONS.includes(rawUnit)
    ? rawUnit
    : (UNIT_OPTIONS.includes(normalized) ? normalized : null);

  let optionsHtml = "";
  if (!matchedStandard && rawUnit) {
    optionsHtml += `<option value="${escapeHtml(rawUnit)}" selected>${escapeHtml(rawUnit)}</option>`;
  }

  optionsHtml += UNIT_OPTIONS.map((unit) => {
    const isSelected = matchedStandard === unit ? "selected" : "";
    return `<option value="${unit}" ${isSelected}>${unit}</option>`;
  }).join("");

  return optionsHtml;
}

function buildPriceCellHtml(item, pricing) {
  if (pricing.status === "incompatible") {
    return `
      <div class="unit-mismatch-box">
        <span class="unit-mismatch-badge" title="Base unit (${escapeHtml(pricing.base.baseUnit)}) cannot auto-convert to ${escapeHtml(pricing.buyingUnit)}">
          ⚠️ Unit mismatch
        </span>
        <button type="button" class="btn-link-sm" data-action="edit-item" data-item-id="${item.id}">Fix rate</button>
      </div>
    `;
  }

  const oldPriceDisplay = pricing.oldPrice && pricing.oldPrice > 0
    ? `₹${Number(pricing.oldPrice).toFixed(2)}`
    : "-";
  const newPriceDisplay =
    pricing.newPrice !== null && (pricing.newPrice > 0 || pricing.base.baseNewPrice > 0)
      ? `₹${Number(pricing.newPrice).toFixed(2)}`
      : "-";

  const modeBadge = pricing.status === "manual"
    ? `<span class="manual-price-badge" title="Manual price override for incompatible unit">Manual</span>`
    : "";

  return `
    <div class="price-container">
      <span class="old-price" title="Previous price">${oldPriceDisplay}</span>
      <span style="color: var(--text-subtle);">→</span>
      <span class="new-price" title="Calculated trip price">${newPriceDisplay}</span>
      ${modeBadge}
    </div>
  `;
}

/* -----------------------------------------------------------
   Core UI Rendering (Preserves Inline Input Focus & Caret)
----------------------------------------------------------- */
function captureInlineFocusState() {
  const active = document.activeElement;
  if (!active || !active.dataset) return null;

  if (active.dataset.action === "inline-qty" || active.dataset.action === "inline-unit") {
    return {
      action: active.dataset.action,
      itemId: active.dataset.itemId,
      value: active.value,
      selectionStart: typeof active.selectionStart === "number" ? active.selectionStart : null,
      selectionEnd: typeof active.selectionEnd === "number" ? active.selectionEnd : null
    };
  }
  return null;
}

function restoreInlineFocusState(focusState) {
  if (!focusState) return;
  const selector = `[data-action="${focusState.action}"][data-item-id="${focusState.itemId}"]`;
  const target = document.querySelector(selector);
  if (!target) return;

  target.focus({ preventScroll: true });
  if (focusState.action === "inline-qty") {
    if (pendingInlineDrafts.has(focusState.itemId)) {
      target.value = focusState.value;
    }
    if (focusState.selectionStart !== null && focusState.selectionEnd !== null) {
      try {
        target.setSelectionRange(focusState.selectionStart, focusState.selectionEnd);
      } catch {
        // Number inputs may disallow selectionRange on some browsers
      }
    }
  }
}

function renderApp() {
  const container = document.getElementById("categories-container");
  const emptyState = document.getElementById("empty-state");

  if (!container) return;

  const focusSnapshot = captureInlineFocusState();

  if (categories.length === 0) {
    container.innerHTML = "";
    emptyState.style.display = "block";
    updateCounters();
    return;
  }

  emptyState.style.display = "none";

  // Build HTML for each Category Card
  let html = "";

  categories.forEach((cat, catIndex) => {
    // Filter and sort items within this category
    const catItems = getProcessedCategoryItems(cat.id);
    const totalCatItems = items.filter(i => i.categoryId === cat.id).length;

    // If search active and no items match, hide category
    if (searchQuery && catItems.length === 0 && !cat.name.toLowerCase().includes(searchQuery)) {
      return;
    }

    const sortMode = categorySortModes[cat.id] || "manual";
    const sortBadgeText = sortMode === "asc" ? "A-Z ↑" : sortMode === "desc" ? "Z-A ↓" : "A-Z";
    const isSortActive = sortMode !== "manual";

    html += `
      <article 
        class="category-card" 
        data-cat-id="${cat.id}" 
        data-cat-index="${catIndex}"
        draggable="true"
      >
        <header class="category-header">
          <div class="category-title-area">
            <span class="drag-handle cat-drag-handle" title="Drag to reorder category">⋮⋮</span>
            <span class="category-name-text">${escapeHtml(cat.name)}</span>
            <span class="category-count-badge">${totalCatItems} ${totalCatItems === 1 ? 'item' : 'items'}</span>
          </div>
          <div class="category-header-controls">
            <button 
              class="sort-az-btn ${isSortActive ? 'active' : ''}" 
              data-cat-id="${cat.id}"
              title="Toggle A-Z alphabetical sorting for this category"
            >
              <span>${sortBadgeText}</span>
            </button>
            <button class="btn btn-secondary btn-sm" data-action="add-item-to-cat" data-cat-id="${cat.id}">
              + Add
            </button>
            <button class="btn-icon-only" data-action="edit-cat" data-cat-id="${cat.id}" title="Rename category">
              ✏️
            </button>
            <button class="btn-icon-only" data-action="delete-cat" data-cat-id="${cat.id}" title="Delete category">
              🗑️
            </button>
          </div>
        </header>

        <div class="table-wrapper">
          <table class="grocery-table">
            <thead>
              <tr>
                <th style="width: 32px;"></th>
                <th style="width: 44px; text-align: center;">Pick</th>
                <th>Item &amp; Base Rate</th>
                <th style="width: 175px;">Buy Qty / Unit</th>
                <th style="width: 175px;">Trip Price (Old / New)</th>
                <th style="width: 130px;">Price Updated</th>
                <th style="width: 80px; text-align: right;">Actions</th>
              </tr>
            </thead>
            <tbody data-cat-id="${cat.id}">
    `;

    if (catItems.length === 0) {
      html += `
        <tr>
          <td colspan="7" class="empty-category-notice">
            ${searchQuery ? 'No items match your search.' : 'No items yet in this category. Click "+ Add" to create one.'}
          </td>
        </tr>
      `;
    } else {
      catItems.forEach((rawItem, itemIdx) => {
        const effectiveItem = getEffectiveItemState(rawItem);
        const pricing = calculateTripPricing(effectiveItem);
        const isSelected = Boolean(effectiveItem.selected);
        const formattedDate = formatTimestamp(effectiveItem.priceTimestamp);

        const baseRateText = formatBaseRateLabel(pricing.base);
        const basePrefix = pricing.base.isLegacyInferred ? "Saved rate:" : "Base:";
        const legacyTag = pricing.base.isLegacyInferred
          ? `<span class="legacy-rate-tag" title="Inferred from existing item data — click Edit to verify base rate">Legacy</span>`
          : "";

        const displayQty = formatQuantityNumber(effectiveItem.quantity ?? 1);
        const displayUnit = effectiveItem.unit || pricing.base.baseUnit;
        const mismatchRowClass = pricing.status === "incompatible" ? "row-unit-mismatch" : "";

        html += `
          <tr 
            class="${isSelected ? 'row-selected' : ''} ${mismatchRowClass}" 
            data-item-id="${rawItem.id}"
            data-item-index="${itemIdx}"
            data-cat-id="${cat.id}"
            draggable="true"
          >
            <td style="width: 32px; text-align: center;">
              <span class="drag-handle item-drag-handle" title="Drag to reorder item">⋮⋮</span>
            </td>
            <td class="checkbox-cell">
              <input 
                type="checkbox" 
                class="custom-checkbox" 
                data-action="toggle-select" 
                data-item-id="${rawItem.id}" 
                ${isSelected ? 'checked' : ''}
              >
            </td>
            <td class="item-name-cell">
              <div class="item-name-main">${escapeHtml(rawItem.name)}</div>
              <div class="item-base-rate ${pricing.base.isLegacyInferred ? 'is-legacy' : ''}">
                <span>${basePrefix} ${escapeHtml(baseRateText)}</span>
                ${legacyTag}
              </div>
            </td>
            <td class="qty-inline-cell">
              <div class="inline-qty-group">
                <input 
                  type="number" 
                  class="inline-qty-input" 
                  data-action="inline-qty" 
                  data-item-id="${rawItem.id}" 
                  min="0.01" 
                  step="any" 
                  value="${escapeHtml(displayQty)}"
                  aria-label="Buying quantity for ${escapeHtml(rawItem.name)}"
                >
                <select 
                  class="inline-unit-select" 
                  data-action="inline-unit" 
                  data-item-id="${rawItem.id}"
                  aria-label="Buying unit for ${escapeHtml(rawItem.name)}"
                >
                  ${buildUnitOptionsHtml(displayUnit)}
                </select>
              </div>
            </td>
            <td class="price-cell" data-price-cell-for="${rawItem.id}">
              ${buildPriceCellHtml(rawItem, pricing)}
            </td>
            <td>
              <span class="timestamp-badge" title="Auto-recorded when Fixed Base Rate changed">
                🕒 ${formattedDate}
              </span>
            </td>
            <td class="row-actions-cell">
              <button class="btn-icon-only" data-action="edit-item" data-item-id="${rawItem.id}" title="Edit item &amp; base rate">✏️</button>
              <button class="btn-icon-only" data-action="delete-item" data-item-id="${rawItem.id}" title="Delete item">🗑️</button>
            </td>
          </tr>
        `;
      });
    }

    html += `
            </tbody>
          </table>
        </div>
      </article>
    `;
  });

  container.innerHTML = html;

  // Bind dynamic handlers & drag/drop
  attachCategoryCardListeners();
  attachItemRowListeners();
  restoreInlineFocusState(focusSnapshot);
  updateCounters();
}

/* -----------------------------------------------------------
   Sorting & Search Processing
----------------------------------------------------------- */
function getProcessedCategoryItems(categoryId) {
  let catItems = items.filter(item => item.categoryId === categoryId);

  // Apply search filter if active
  if (searchQuery) {
    catItems = catItems.filter(item =>
      item.name.toLowerCase().includes(searchQuery) ||
      (item.unit && item.unit.toLowerCase().includes(searchQuery)) ||
      (item.baseUnit && item.baseUnit.toLowerCase().includes(searchQuery))
    );
  }

  // Apply Per-Category Sorting Mode
  const mode = categorySortModes[categoryId] || "manual";

  if (mode === "asc") {
    catItems.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  } else if (mode === "desc") {
    catItems.sort((a, b) => b.name.localeCompare(a.name, undefined, { sensitivity: 'base' }));
  } else {
    // Manual order
    catItems.sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
  }

  return catItems;
}

/* -----------------------------------------------------------
   Calculations: Counters & Discreet Total Cost
----------------------------------------------------------- */
function updateCounters() {
  const selectedItems = items.filter(item => Boolean(item.selected));

  // Update Selection Counter
  const counterEl = document.getElementById("selected-counter");
  if (counterEl) {
    counterEl.textContent = `${selectedItems.length} ${selectedItems.length === 1 ? 'item' : 'items'} selected`;
  }

  // Calculate Discreet Total Cost using live trip pricing
  let mismatchCount = 0;
  const totalCost = selectedItems.reduce((acc, item) => {
    const pricing = calculateTripPricing(getEffectiveItemState(item));
    if (pricing.status === "incompatible") {
      mismatchCount += 1;
      return acc;
    }
    return acc + (Number(pricing.newPrice) || 0);
  }, 0);

  const totalEl = document.getElementById("total-amount");
  if (totalEl) {
    totalEl.textContent = `₹${totalCost.toFixed(2)}`;
    if (isPriceBlurred) {
      totalEl.classList.add("blurred");
    } else {
      totalEl.classList.remove("blurred");
    }
  }

  const mismatchEl = document.getElementById("total-mismatch-note");
  if (mismatchEl) {
    if (mismatchCount > 0) {
      mismatchEl.textContent = `⚠️ ${mismatchCount} unpriced (unit mismatch)`;
      mismatchEl.style.display = "block";
    } else {
      mismatchEl.style.display = "none";
    }
  }
}

function togglePricePrivacy() {
  isPriceBlurred = !isPriceBlurred;
  const icon = document.getElementById("privacy-icon");
  const totalEl = document.getElementById("total-amount");

  if (isPriceBlurred) {
    icon.textContent = "🙈";
    totalEl.classList.add("blurred");
  } else {
    icon.textContent = "👁️";
    totalEl.classList.remove("blurred");
  }
}

/* -----------------------------------------------------------
   Inline Quantity & Unit Handlers (Debounced + Drag-Safe)
----------------------------------------------------------- */
function refreshInlineRowPrice(itemId) {
  const item = items.find(i => i.id === itemId);
  if (!item) return;

  const effectiveItem = getEffectiveItemState(item);
  const pricing = calculateTripPricing(effectiveItem);

  const priceCell = document.querySelector(`[data-price-cell-for="${itemId}"]`);
  if (priceCell) {
    priceCell.innerHTML = buildPriceCellHtml(item, pricing);
    // Re-bind Fix rate edit button inside updated price cell
    priceCell.querySelectorAll("[data-action='edit-item']").forEach(btn => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        openItemModal(item);
      });
    });
  }

  const row = document.querySelector(`tr[data-item-id="${itemId}"]`);
  if (row) {
    row.classList.toggle("row-unit-mismatch", pricing.status === "incompatible");
  }

  updateCounters();
}

async function commitInlineTripUpdate(itemId) {
  if (inlineSaveTimers.has(itemId)) {
    clearTimeout(inlineSaveTimers.get(itemId));
    inlineSaveTimers.delete(itemId);
  }

  const draft = pendingInlineDrafts.get(itemId);
  if (!draft) return;

  const item = items.find(i => i.id === itemId);
  if (!item) {
    pendingInlineDrafts.delete(itemId);
    return;
  }

  const numericQty = parseFloat(draft.quantity);
  if (!Number.isFinite(numericQty) || numericQty <= 0) {
    return;
  }

  const targetUnit = draft.unit || item.unit || "Nos";

  try {
    await updateItemTripQuantity(itemId, numericQty, targetUnit, item);
    pendingInlineDrafts.delete(itemId);
  } catch (err) {
    console.error("Error updating inline trip quantity:", err);
    showToast("Failed to update quantity. Please check connection.");
  }
}

function scheduleInlineSave(itemId, delayMs = 550) {
  if (inlineSaveTimers.has(itemId)) {
    clearTimeout(inlineSaveTimers.get(itemId));
  }
  const timerId = setTimeout(() => {
    commitInlineTripUpdate(itemId);
  }, delayMs);
  inlineSaveTimers.set(itemId, timerId);
}

async function flushPendingInlineSaves() {
  const pendingIds = Array.from(pendingInlineDrafts.keys());
  for (const itemId of pendingIds) {
    await commitInlineTripUpdate(itemId);
  }
}

/* -----------------------------------------------------------
   Clear All & Undo Mechanism
----------------------------------------------------------- */
async function handleClearAllSelection() {
  const selected = items.filter(i => Boolean(i.selected));
  if (selected.length === 0) {
    showToast("No items are currently selected.", null);
    return;
  }

  lastClearedItems = selected.map(i => i.id);

  try {
    await bulkSetSelection(lastClearedItems, false);

    const secondsLeft = 7;
    showUndoToast(
      `Cleared ${lastClearedItems.length} checked items.`,
      secondsLeft,
      async () => {
        if (lastClearedItems.length > 0) {
          await bulkSetSelection(lastClearedItems, true);
          lastClearedItems = [];
          showToast("Restored selected items!", 2500);
        }
      }
    );
  } catch (err) {
    console.error("Error clearing selection:", err);
    showToast("Failed to clear selection. Please check connection.", 3000);
  }
}

function showUndoToast(message, durationSeconds, onUndo) {
  const toastContainer = document.getElementById("toast-container");
  if (!toastContainer) return;

  toastContainer.innerHTML = "";

  const toast = document.createElement("div");
  toast.className = "toast";

  let remaining = durationSeconds;

  toast.innerHTML = `
    <span>${escapeHtml(message)}</span>
    <button class="toast-undo-btn" id="toast-undo-btn">Undo (${remaining}s)</button>
  `;

  toastContainer.appendChild(toast);

  const undoBtn = toast.querySelector("#toast-undo-btn");

  if (undoTimer) clearInterval(undoTimer);

  undoTimer = setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      clearInterval(undoTimer);
      undoTimer = null;
      toast.remove();
    } else {
      undoBtn.textContent = `Undo (${remaining}s)`;
    }
  }, 1000);

  undoBtn.addEventListener("click", () => {
    clearInterval(undoTimer);
    undoTimer = null;
    toast.remove();
    onUndo();
  });
}

function showToast(message, duration = 3000) {
  const toastContainer = document.getElementById("toast-container");
  if (!toastContainer) return;

  const toast = document.createElement("div");
  toast.className = "toast";
  toast.innerHTML = `<span>${escapeHtml(message)}</span>`;
  toastContainer.appendChild(toast);

  if (duration) {
    setTimeout(() => {
      toast.remove();
    }, duration);
  }
}

/* -----------------------------------------------------------
   Category Header & Row Interactive Event Attachments
----------------------------------------------------------- */
function attachCategoryCardListeners() {
  // A-Z Sort button toggles
  document.querySelectorAll(".sort-az-btn").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const catId = btn.dataset.catId;
      const current = categorySortModes[catId] || "manual";
      if (current === "manual") {
        categorySortModes[catId] = "asc";
      } else if (current === "asc") {
        categorySortModes[catId] = "desc";
      } else {
        categorySortModes[catId] = "manual";
      }
      renderApp();
    });
  });

  // Category Header Buttons
  document.querySelectorAll("[data-action='add-item-to-cat']").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openItemModal(null, btn.dataset.catId);
    });
  });

  document.querySelectorAll("[data-action='edit-cat']").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const cat = categories.find(c => c.id === btn.dataset.catId);
      if (cat) openCategoryModal(cat);
    });
  });

  document.querySelectorAll("[data-action='delete-cat']").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const catId = btn.dataset.catId;
      const cat = categories.find(c => c.id === catId);
      if (!cat) return;

      const catItems = items.filter(i => i.categoryId === catId);
      const warningText = catItems.length > 0
        ? `Are you sure you want to delete the category "${cat.name}" and ALL ${catItems.length} item(s) inside it? This action cannot be undone.`
        : `Are you sure you want to delete the category "${cat.name}"?`;

      openConfirmModal("Delete Category", warningText, async () => {
        try {
          await deleteCategoryCascade(catId);
          showToast(`Deleted category "${cat.name}".`);
        } catch (err) {
          console.error("Error deleting category:", err);
          showToast("Failed to delete category.");
        }
      });
    });
  });

  // Drag and drop for Categories
  const categoryCards = document.querySelectorAll(".category-card");
  categoryCards.forEach((card) => {
    card.addEventListener("dragstart", (e) => {
      if (e.target.closest(".grocery-table") || e.target.closest("input, select, button")) return;
      draggedCategoryIndex = Number(card.dataset.catIndex);
      card.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", "category");
    });

    card.addEventListener("dragover", (e) => {
      if (draggedCategoryIndex === null) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      card.classList.add("drag-over");
    });

    card.addEventListener("dragleave", () => {
      card.classList.remove("drag-over");
    });

    card.addEventListener("drop", async (e) => {
      if (draggedCategoryIndex === null) return;
      e.preventDefault();
      card.classList.remove("drag-over");
      const targetIndex = Number(card.dataset.catIndex);

      if (draggedCategoryIndex !== targetIndex && targetIndex !== undefined) {
        const reordered = [...categories];
        const [movedCat] = reordered.splice(draggedCategoryIndex, 1);
        reordered.splice(targetIndex, 0, movedCat);

        categories = reordered;
        renderApp();

        try {
          await updateCategoriesOrder(reordered);
        } catch (err) {
          console.error("Error updating category order:", err);
        }
      }
      draggedCategoryIndex = null;
    });

    card.addEventListener("dragend", () => {
      card.classList.remove("dragging");
      draggedCategoryIndex = null;
      document.querySelectorAll(".category-card").forEach(c => c.classList.remove("drag-over"));
    });
  });
}

function attachItemRowListeners() {
  // Checkbox toggle
  document.querySelectorAll("[data-action='toggle-select']").forEach(chk => {
    chk.addEventListener("change", async () => {
      const itemId = chk.dataset.itemId;
      const isChecked = chk.checked;
      try {
        await setItemSelected(itemId, isChecked);
      } catch (err) {
        console.error("Error updating selection:", err);
      }
    });
  });

  // Inline Buying Quantity input
  document.querySelectorAll("[data-action='inline-qty']").forEach(input => {
    const itemId = input.dataset.itemId;

    input.addEventListener("click", (e) => e.stopPropagation());

    input.addEventListener("input", () => {
      const item = items.find(i => i.id === itemId);
      if (!item) return;

      const unitSelect = document.querySelector(`[data-action='inline-unit'][data-item-id="${itemId}"]`);
      const currentUnit = unitSelect ? unitSelect.value : item.unit;
      const numericQty = parseFloat(input.value);

      pendingInlineDrafts.set(itemId, {
        quantity: Number.isFinite(numericQty) && numericQty > 0 ? numericQty : 0,
        unit: currentUnit
      });

      refreshInlineRowPrice(itemId);
      if (Number.isFinite(numericQty) && numericQty > 0) {
        scheduleInlineSave(itemId, 550);
      }
    });

    input.addEventListener("change", () => {
      const numericQty = parseFloat(input.value);
      const item = items.find(i => i.id === itemId);
      if (!item) return;

      if (!Number.isFinite(numericQty) || numericQty <= 0) {
        pendingInlineDrafts.delete(itemId);
        input.value = formatQuantityNumber(item.quantity ?? 1);
        refreshInlineRowPrice(itemId);
        return;
      }

      const unitSelect = document.querySelector(`[data-action='inline-unit'][data-item-id="${itemId}"]`);
      pendingInlineDrafts.set(itemId, {
        quantity: numericQty,
        unit: unitSelect ? unitSelect.value : item.unit
      });
      commitInlineTripUpdate(itemId);
    });

    input.addEventListener("blur", async () => {
      const numericQty = parseFloat(input.value);
      const item = items.find(i => i.id === itemId);
      if (!item) return;

      if (!Number.isFinite(numericQty) || numericQty <= 0) {
        pendingInlineDrafts.delete(itemId);
        input.value = formatQuantityNumber(item.quantity ?? 1);
        refreshInlineRowPrice(itemId);
      } else if (pendingInlineDrafts.has(itemId)) {
        await commitInlineTripUpdate(itemId);
      }

      if (pendingRenderAfterInlineBlur) {
        pendingRenderAfterInlineBlur = false;
        renderApp();
      }
    });
  });

  // Inline Buying Unit select
  document.querySelectorAll("[data-action='inline-unit']").forEach(select => {
    const itemId = select.dataset.itemId;

    select.addEventListener("click", (e) => e.stopPropagation());

    select.addEventListener("change", async () => {
      const item = items.find(i => i.id === itemId);
      if (!item) return;

      const qtyInput = document.querySelector(`[data-action='inline-qty'][data-item-id="${itemId}"]`);
      const numericQty = qtyInput ? parseFloat(qtyInput.value) : Number(item.quantity);
      const validQty = Number.isFinite(numericQty) && numericQty > 0 ? numericQty : (Number(item.quantity) || 1);

      pendingInlineDrafts.set(itemId, {
        quantity: validQty,
        unit: select.value
      });

      refreshInlineRowPrice(itemId);
      await commitInlineTripUpdate(itemId);
    });
  });

  // Edit Item button
  document.querySelectorAll("[data-action='edit-item']").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const item = items.find(i => i.id === btn.dataset.itemId);
      if (item) openItemModal(item);
    });
  });

  // Delete Item button with STRICT confirmation
  document.querySelectorAll("[data-action='delete-item']").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const itemId = btn.dataset.itemId;
      const item = items.find(i => i.id === itemId);
      if (!item) return;

      openConfirmModal(
        "Delete Grocery Item",
        `Are you sure you want to permanently delete "${item.name}"?`,
        async () => {
          try {
            await deleteItem(itemId);
            showToast(`Deleted "${item.name}".`);
          } catch (err) {
            console.error("Error deleting item:", err);
            showToast("Failed to delete item.");
          }
        }
      );
    });
  });

  // Item Drag and Drop reordering within category (isolated from inline inputs/selects)
  const itemRows = document.querySelectorAll(".grocery-table tbody tr[draggable='true']");
  itemRows.forEach((row) => {
    const disableRowDragTemporarily = (e) => {
      if (e.target.closest("input, select, button, label, .inline-qty-group")) {
        row.setAttribute("draggable", "false");
      }
    };

    const restoreRowDrag = () => {
      if (row.getAttribute("draggable") !== "true") {
        row.setAttribute("draggable", "true");
      }
    };

    row.addEventListener("pointerdown", disableRowDragTemporarily);
    row.addEventListener("mousedown", disableRowDragTemporarily);
    row.addEventListener("pointerup", restoreRowDrag);
    row.addEventListener("mouseup", restoreRowDrag);
    row.addEventListener("mouseleave", restoreRowDrag);

    row.addEventListener("dragstart", (e) => {
      if (e.target.closest("input, select, button, label, .inline-qty-group")) {
        e.preventDefault();
        return;
      }
      e.stopPropagation();
      draggedItemInfo = {
        catId: row.dataset.catId,
        index: Number(row.dataset.itemIndex),
        itemId: row.dataset.itemId
      };
      row.classList.add("dragging-row");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", "item");
    });

    row.addEventListener("dragover", (e) => {
      if (!draggedItemInfo) return;
      if (draggedItemInfo.catId === row.dataset.catId) {
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "move";
        row.classList.add("drag-row-over");
      }
    });

    row.addEventListener("dragleave", (e) => {
      e.stopPropagation();
      row.classList.remove("drag-row-over");
    });

    row.addEventListener("drop", async (e) => {
      if (!draggedItemInfo) return;
      e.preventDefault();
      e.stopPropagation();
      row.classList.remove("drag-row-over");

      const targetCatId = row.dataset.catId;
      const targetIndex = Number(row.dataset.itemIndex);

      if (draggedItemInfo.catId === targetCatId && draggedItemInfo.index !== targetIndex) {
        const catItems = getProcessedCategoryItems(targetCatId);
        const [moved] = catItems.splice(draggedItemInfo.index, 1);
        catItems.splice(targetIndex, 0, moved);

        categorySortModes[targetCatId] = "manual";
        renderApp();

        try {
          await updateItemsOrder(catItems);
        } catch (err) {
          console.error("Error updating items order:", err);
        }
      }
      draggedItemInfo = null;
    });

    row.addEventListener("dragend", () => {
      row.classList.remove("dragging-row");
      draggedItemInfo = null;
      document.querySelectorAll(".grocery-table tbody tr").forEach(r => r.classList.remove("drag-row-over"));
    });
  });
}

/* -----------------------------------------------------------
   Modals: Item (with Base Rate & Live Calc), Category, Confirm
----------------------------------------------------------- */

function ensureSelectContainsUnit(selectEl, unitValue) {
  const raw = String(unitValue || "Nos").trim();
  const normalized = normalizeUnitName(raw);

  // Remove any previously injected custom option
  selectEl.querySelectorAll("option[data-custom-unit='true']").forEach(opt => opt.remove());

  const existingMatch = Array.from(selectEl.options).find(
    opt => opt.value === raw || opt.value === normalized
  );
  if (existingMatch) {
    selectEl.value = existingMatch.value;
  } else if (raw) {
    const customOpt = document.createElement("option");
    customOpt.value = raw;
    customOpt.textContent = raw;
    customOpt.dataset.customUnit = "true";
    selectEl.prepend(customOpt);
    selectEl.value = raw;
  }
}

function updateModalPreview() {
  const baseQty = parseFloat(document.getElementById("item-base-quantity").value) || 0;
  const baseUnit = document.getElementById("item-base-unit").value;
  const baseNewPrice = roundCurrency(document.getElementById("item-base-new-price").value || 0);
  const baseOldPrice = roundCurrency(document.getElementById("item-base-old-price").value || 0);

  const buyQty = parseFloat(document.getElementById("item-quantity").value) || 0;
  const buyUnit = document.getElementById("item-unit").value;

  const manualOverrideChecked = document.getElementById("item-manual-override").checked;
  const manualNewPrice = roundCurrency(document.getElementById("item-manual-new-price").value || 0);
  const manualOldPrice = roundCurrency(document.getElementById("item-manual-old-price").value || 0);

  // Base Rate Summary Pill
  const ratePill = document.getElementById("modal-base-rate-summary");
  ratePill.textContent = formatBaseRateLabel({
    baseQuantity: baseQty > 0 ? baseQty : 1,
    baseUnit,
    baseNewPrice
  });

  const pricing = calculateTripPricing({
    baseQuantity: baseQty > 0 ? baseQty : 1,
    baseUnit,
    baseNewPrice,
    baseOldPrice,
    quantity: buyQty > 0 ? buyQty : 0,
    unit: buyUnit,
    manualPriceOverride: manualOverrideChecked,
    newPrice: manualNewPrice,
    oldPrice: manualOldPrice
  });

  const previewBox = document.getElementById("modal-calc-preview");
  const previewValue = document.getElementById("modal-calc-value");
  const previewSub = document.getElementById("modal-calc-sub");
  const manualGroup = document.getElementById("manual-price-group");
  const manualInputs = document.getElementById("manual-price-inputs");

  if (pricing.status === "auto") {
    previewBox.classList.remove("is-mismatch");
    manualGroup.style.display = "none";
    manualInputs.style.display = "none";

    const oldSuffix = pricing.oldPrice > 0 ? ` (Old: ₹${pricing.oldPrice.toFixed(2)})` : "";
    previewValue.textContent = `₹${pricing.newPrice.toFixed(2)}${oldSuffix}`;

    const multFormatted = formatQuantityNumber(pricing.multiplier ?? 0);
    previewSub.textContent = `${formatQuantityNumber(buyQty)} ${buyUnit} = ${multFormatted}× base rate (${formatBaseRateLabel(pricing.base)})`;
  } else {
    manualGroup.style.display = "block";
    manualInputs.style.display = manualOverrideChecked ? "grid" : "none";

    if (pricing.status === "manual") {
      previewBox.classList.remove("is-mismatch");
      const oldSuffix = pricing.oldPrice > 0 ? ` (Old: ₹${pricing.oldPrice.toFixed(2)})` : "";
      previewValue.textContent = `₹${pricing.newPrice.toFixed(2)}${oldSuffix}`;
      previewSub.textContent = `Manual trip price applied (${buyUnit} is not convertible from ${baseUnit})`;
    } else {
      previewBox.classList.add("is-mismatch");
      previewValue.textContent = "Unit Mismatch";
      previewSub.textContent = `'${buyUnit}' cannot convert from Base Unit '${baseUnit}'. Update Base Unit above or enter a manual price below.`;
    }
  }
}

// 1. Item Modal
function openItemModal(itemToEdit = null, defaultCatId = null) {
  const modal = document.getElementById("item-modal");
  const form = document.getElementById("item-form");
  const title = document.getElementById("item-modal-title");
  const categorySelect = document.getElementById("item-category");

  categorySelect.innerHTML = categories
    .map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
    .join("");

  if (categories.length === 0) {
    alert("Please create at least one category before adding items.");
    openCategoryModal();
    return;
  }

  form.reset();
  document.getElementById("roll-old-price-wrapper").style.display = "none";
  document.getElementById("item-roll-old-price").checked = false;
  document.getElementById("item-manual-override").checked = false;

  const baseUnitEl = document.getElementById("item-base-unit");
  const buyUnitEl = document.getElementById("item-unit");

  if (itemToEdit) {
    const effective = getEffectiveItemState(itemToEdit);
    const base = resolveBaseRate(effective);

    itemModalState.isEditing = true;
    itemModalState.savedBaseNewPrice = base.baseNewPrice;
    itemModalState.originalBaseOldPrice = base.baseOldPrice;
    itemModalState.tripSyncedWithBase = false;
    itemModalState.userTouchedOldBasePrice = false;

    title.textContent = "Edit Grocery Item";
    document.getElementById("item-id").value = itemToEdit.id;
    document.getElementById("item-name").value = itemToEdit.name || "";
    categorySelect.value = itemToEdit.categoryId;

    document.getElementById("item-base-quantity").value = formatQuantityNumber(base.baseQuantity);
    ensureSelectContainsUnit(baseUnitEl, base.baseUnit);
    document.getElementById("item-base-new-price").value = base.baseNewPrice > 0 ? base.baseNewPrice : "";
    document.getElementById("item-base-old-price").value = base.baseOldPrice > 0 ? base.baseOldPrice : "";

    document.getElementById("item-quantity").value = formatQuantityNumber(effective.quantity || base.baseQuantity);
    ensureSelectContainsUnit(buyUnitEl, effective.unit || base.baseUnit);

    if (itemToEdit.manualPriceOverride) {
      document.getElementById("item-manual-override").checked = true;
      document.getElementById("item-manual-new-price").value = itemToEdit.newPrice > 0 ? itemToEdit.newPrice : "";
      document.getElementById("item-manual-old-price").value = itemToEdit.oldPrice > 0 ? itemToEdit.oldPrice : "";
    }
  } else {
    itemModalState.isEditing = false;
    itemModalState.savedBaseNewPrice = 0;
    itemModalState.originalBaseOldPrice = 0;
    itemModalState.tripSyncedWithBase = true;
    itemModalState.userTouchedOldBasePrice = false;

    title.textContent = "Add Grocery Item";
    document.getElementById("item-id").value = "";
    if (defaultCatId) {
      categorySelect.value = defaultCatId;
    }

    document.getElementById("item-base-quantity").value = "1";
    ensureSelectContainsUnit(baseUnitEl, "Nos");
    document.getElementById("item-base-new-price").value = "";
    document.getElementById("item-base-old-price").value = "";
    document.getElementById("item-quantity").value = "1";
    ensureSelectContainsUnit(buyUnitEl, "Nos");
  }

  updateModalPreview();
  modal.classList.add("open");
  document.getElementById("item-name").focus();
}

function closeItemModal() {
  document.getElementById("item-modal").classList.remove("open");
}

async function handleItemFormSubmit(e) {
  e.preventDefault();
  const id = document.getElementById("item-id").value;
  const name = document.getElementById("item-name").value.trim();
  const categoryId = document.getElementById("item-category").value;

  const baseQuantity = parseFloat(document.getElementById("item-base-quantity").value) || 1;
  const baseUnit = document.getElementById("item-base-unit").value;
  const baseNewPrice = parseFloat(document.getElementById("item-base-new-price").value) || 0;
  let baseOldPrice = parseFloat(document.getElementById("item-base-old-price").value) || 0;

  if (
    itemModalState.isEditing &&
    document.getElementById("item-roll-old-price").checked &&
    itemModalState.savedBaseNewPrice > 0
  ) {
    baseOldPrice = itemModalState.savedBaseNewPrice;
  }

  const quantity = parseFloat(document.getElementById("item-quantity").value) || 1;
  const unit = document.getElementById("item-unit").value;

  const manualOverrideChecked = document.getElementById("item-manual-override").checked;
  const manualNewPrice = parseFloat(document.getElementById("item-manual-new-price").value) || 0;
  const manualOldPrice = parseFloat(document.getElementById("item-manual-old-price").value) || 0;

  if (!name || !categoryId) return;

  const itemPayload = {
    name,
    categoryId,
    baseQuantity,
    baseUnit,
    baseNewPrice,
    baseOldPrice,
    quantity,
    unit,
    manualPriceOverride: manualOverrideChecked,
    manualNewPrice,
    manualOldPrice
  };

  try {
    if (id) {
      if (inlineSaveTimers.has(id)) {
        clearTimeout(inlineSaveTimers.get(id));
        inlineSaveTimers.delete(id);
      }
      pendingInlineDrafts.delete(id);

      const current = items.find(i => i.id === id);
      await updateItem(id, itemPayload, current);
      showToast(`Updated "${name}".`);
    } else {
      itemPayload.selected = true; // Auto-select new items for shopping
      const existingInCat = items.filter(i => i.categoryId === categoryId);
      itemPayload.order = existingInCat.length;
      await addItem(itemPayload);
      showToast(`Added "${name}".`);
    }
    closeItemModal();
  } catch (err) {
    console.error("Error saving item:", err);
    showToast("Error saving item. Please try again.");
  }
}

// 2. Category Modal
function openCategoryModal(catToEdit = null) {
  const modal = document.getElementById("category-modal");
  const title = document.getElementById("category-modal-title");
  const form = document.getElementById("category-form");

  form.reset();

  if (catToEdit) {
    title.textContent = "Edit Category Name";
    document.getElementById("category-id").value = catToEdit.id;
    document.getElementById("category-name").value = catToEdit.name;
  } else {
    title.textContent = "Add New Category";
    document.getElementById("category-id").value = "";
  }

  modal.classList.add("open");
  document.getElementById("category-name").focus();
}

function closeCategoryModal() {
  document.getElementById("category-modal").classList.remove("open");
}

async function handleCategoryFormSubmit(e) {
  e.preventDefault();
  const id = document.getElementById("category-id").value;
  const name = document.getElementById("category-name").value.trim();

  if (!name) return;

  try {
    if (id) {
      await updateCategory(id, name);
      showToast(`Renamed category to "${name}".`);
    } else {
      await addCategory(name, categories.length);
      showToast(`Created category "${name}".`);
    }
    closeCategoryModal();
  } catch (err) {
    console.error("Error saving category:", err);
    showToast("Error saving category.");
  }
}

// 3. Strict Confirmation Modal
function openConfirmModal(titleText, messageText, onConfirm) {
  const modal = document.getElementById("confirm-modal");
  document.getElementById("confirm-modal-title").textContent = titleText;
  document.getElementById("confirm-modal-message").textContent = messageText;
  pendingConfirmAction = onConfirm;
  modal.classList.add("open");
}

function closeConfirmModal() {
  document.getElementById("confirm-modal").classList.remove("open");
  pendingConfirmAction = null;
}

/* -----------------------------------------------------------
   Helper Utility Functions
----------------------------------------------------------- */
function formatTimestamp(isoString) {
  if (!isoString) return "-";
  try {
    const d = new Date(isoString);
    if (isNaN(d.getTime())) return "-";
    return d.toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric"
    });
  } catch {
    return "-";
  }
}

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
