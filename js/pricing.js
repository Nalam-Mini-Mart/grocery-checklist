/**
 * Shared Unit Conversion & Fixed Base Rate Pricing Engine
 * Handles automatic rupee calculation across compatible weight/volume/count units
 * and graceful non-destructive fallback for existing legacy Firestore records.
 */

export const UNIT_OPTIONS = [
  "Grams",
  "Kgs",
  "Litres",
  "ml",
  "Packets",
  "Bottles",
  "Boxes",
  "Nos"
];

const UNIT_DEFINITIONS = {
  grams: { canonical: "Grams", family: "weight", factor: 1 },
  gram: { canonical: "Grams", family: "weight", factor: 1 },
  gm: { canonical: "Grams", family: "weight", factor: 1 },
  gms: { canonical: "Grams", family: "weight", factor: 1 },
  g: { canonical: "Grams", family: "weight", factor: 1 },

  kgs: { canonical: "Kgs", family: "weight", factor: 1000 },
  kg: { canonical: "Kgs", family: "weight", factor: 1000 },

  ml: { canonical: "ml", family: "volume", factor: 1 },

  litres: { canonical: "Litres", family: "volume", factor: 1000 },
  litre: { canonical: "Litres", family: "volume", factor: 1000 },
  ltr: { canonical: "Litres", family: "volume", factor: 1000 },
  lr: { canonical: "Litres", family: "volume", factor: 1000 },
  l: { canonical: "Litres", family: "volume", factor: 1000 },

  packets: { canonical: "Packets", family: "count:packets", factor: 1 },
  packet: { canonical: "Packets", family: "count:packets", factor: 1 },
  pkt: { canonical: "Packets", family: "count:packets", factor: 1 },
  pkts: { canonical: "Packets", family: "count:packets", factor: 1 },
  pk: { canonical: "Packets", family: "count:packets", factor: 1 },

  bottles: { canonical: "Bottles", family: "count:bottles", factor: 1 },
  bottle: { canonical: "Bottles", family: "count:bottles", factor: 1 },
  bot: { canonical: "Bottles", family: "count:bottles", factor: 1 },

  boxes: { canonical: "Boxes", family: "count:boxes", factor: 1 },
  box: { canonical: "Boxes", family: "count:boxes", factor: 1 },

  nos: { canonical: "Nos", family: "count:nos", factor: 1 },
  no: { canonical: "Nos", family: "count:nos", factor: 1 },
  pcs: { canonical: "Nos", family: "count:nos", factor: 1 },
  pc: { canonical: "Nos", family: "count:nos", factor: 1 }
};

/**
 * Round a numeric currency value cleanly to 2 decimal places.
 */
export function roundCurrency(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

/**
 * Return unit metadata (family & conversion factor) for any unit string.
 * Unknown custom units form their own isolated family so same-unit scaling still works.
 */
export function getUnitMeta(unitStr) {
  const raw = String(unitStr || "Nos").trim();
  const key = raw.toLowerCase();
  if (UNIT_DEFINITIONS[key]) {
    return UNIT_DEFINITIONS[key];
  }
  return {
    canonical: raw || "Nos",
    family: `custom:${key || "nos"}`,
    factor: 1
  };
}

/**
 * Normalize unit string to a standard option if matched, otherwise keep custom unit text.
 */
export function normalizeUnitName(unitStr) {
  return getUnitMeta(unitStr).canonical;
}

/**
 * Check whether two units can convert to each other (e.g. Kgs <-> Grams, Litres <-> ml, or identical).
 */
export function areUnitsCompatible(buyingUnit, baseUnit) {
  return getUnitMeta(buyingUnit).family === getUnitMeta(baseUnit).family;
}

/**
 * Compute scaling multiplier between buying quantity/unit and base quantity/unit.
 * Returns { compatible: boolean, multiplier: number | null }.
 */
export function getConversionMultiplier(buyingQty, buyingUnit, baseQty, baseUnit) {
  const refQty = Number(baseQty);
  if (!Number.isFinite(refQty) || refQty <= 0) {
    return { compatible: false, multiplier: null };
  }

  const buyMeta = getUnitMeta(buyingUnit);
  const baseMeta = getUnitMeta(baseUnit);

  if (buyMeta.family !== baseMeta.family) {
    return { compatible: false, multiplier: null };
  }

  const bQty = Number(buyingQty);
  if (!Number.isFinite(bQty) || bQty < 0) {
    return { compatible: true, multiplier: 0 };
  }

  const buyInFamilyUnits = bQty * buyMeta.factor;
  const baseInFamilyUnits = refQty * baseMeta.factor;
  return {
    compatible: true,
    multiplier: buyInFamilyUnits / baseInFamilyUnits
  };
}

/**
 * Non-destructively resolve an item's Fixed Base Rate.
 * Existing Firestore documents without base* fields safely infer from saved quantity/unit/price.
 */
export function resolveBaseRate(item) {
  const hasExplicitBase =
    item &&
    item.baseNewPrice !== undefined &&
    item.baseNewPrice !== null &&
    Number(item.baseQuantity) > 0 &&
    Boolean(item.baseUnit);

  if (hasExplicitBase) {
    return {
      baseQuantity: Number(item.baseQuantity),
      baseUnit: item.baseUnit,
      baseNewPrice: roundCurrency(item.baseNewPrice),
      baseOldPrice: roundCurrency(item.baseOldPrice || 0),
      isLegacyInferred: false
    };
  }

  const fallbackQty = Number(item?.quantity);
  return {
    baseQuantity: Number.isFinite(fallbackQty) && fallbackQty > 0 ? fallbackQty : 1,
    baseUnit: item?.unit || "Nos",
    baseNewPrice: roundCurrency(item?.newPrice || 0),
    baseOldPrice: roundCurrency(item?.oldPrice || 0),
    isLegacyInferred: true
  };
}

/**
 * Calculate the live trip price details for an item.
 * - "auto": compatible units scaled cleanly from Fixed Base Rate
 * - "manual": incompatible units with explicit manual override price entered by user
 * - "incompatible": incompatible units with no manual price (never guesses a wrong price)
 */
export function calculateTripPricing(item) {
  const base = resolveBaseRate(item);
  const buyingQuantity = Number(item?.quantity);
  const validBuyingQty = Number.isFinite(buyingQuantity) && buyingQuantity > 0 ? buyingQuantity : 0;
  const buyingUnit = item?.unit || base.baseUnit;

  const { compatible, multiplier } = getConversionMultiplier(
    validBuyingQty,
    buyingUnit,
    base.baseQuantity,
    base.baseUnit
  );

  if (compatible) {
    const newPrice = roundCurrency(base.baseNewPrice * multiplier);
    const oldPrice = base.baseOldPrice > 0 ? roundCurrency(base.baseOldPrice * multiplier) : 0;
    return {
      status: "auto",
      compatible: true,
      newPrice,
      oldPrice,
      multiplier,
      buyingQuantity: validBuyingQty,
      buyingUnit,
      base
    };
  }

  if (item?.manualPriceOverride === true) {
    return {
      status: "manual",
      compatible: false,
      newPrice: roundCurrency(item?.newPrice || 0),
      oldPrice: roundCurrency(item?.oldPrice || 0),
      multiplier: null,
      buyingQuantity: validBuyingQty,
      buyingUnit,
      base
    };
  }

  return {
    status: "incompatible",
    compatible: false,
    newPrice: null,
    oldPrice: null,
    multiplier: null,
    buyingQuantity: validBuyingQty,
    buyingUnit,
    base
  };
}

/**
 * Determine whether the item's Fixed Base Rate (or manual override price) actually changed,
 * so priceTimestamp is only updated on true rate/price changes rather than quantity changes.
 */
export function didBaseRateChange(previousItem, nextBase, nextManualState = {}) {
  if (!previousItem) return true;

  const prevBase = resolveBaseRate(previousItem);

  // If units are incompatible and manual override is active, check manual price change
  if (nextManualState.manualPriceOverride) {
    const prevManualPrice = roundCurrency(previousItem.newPrice || 0);
    const nextManualPrice = roundCurrency(nextManualState.manualNewPrice || 0);
    if (!previousItem.manualPriceOverride || prevManualPrice !== nextManualPrice) {
      return true;
    }
  }

  // Compare new base price directly
  if (roundCurrency(prevBase.baseNewPrice) !== roundCurrency(nextBase.baseNewPrice)) {
    return true;
  }

  // Compare normalized base rate if units are compatible (e.g. changing ₹60/2 Kgs -> ₹60/1 Kg)
  const { compatible, multiplier } = getConversionMultiplier(
    nextBase.baseQuantity,
    nextBase.baseUnit,
    prevBase.baseQuantity,
    prevBase.baseUnit
  );

  if (!compatible) {
    return true;
  }

  const equivalentPriceAtNextBase = roundCurrency(prevBase.baseNewPrice * multiplier);
  return equivalentPriceAtNextBase !== roundCurrency(nextBase.baseNewPrice);
}

/**
 * Format numeric quantities cleanly without trailing unnecessary zeroes.
 */
export function formatQuantityNumber(qty) {
  const num = Number(qty);
  if (!Number.isFinite(num)) return "0";
  return Number(num.toFixed(3)).toString();
}

/**
 * Format a compact human-readable Fixed Base Rate string (e.g. "₹60.00 / 1 Kgs").
 */
export function formatBaseRateLabel(base) {
  const priceStr = roundCurrency(base.baseNewPrice).toFixed(2);
  const qtyStr = formatQuantityNumber(base.baseQuantity);
  return `₹${priceStr} / ${qtyStr} ${base.baseUnit}`;
}
