function fallbackNumber(value: number): string {
  return String(value);
}

export function formatMinor(amountMinor: number | undefined, currency: string): string {
  if (typeof amountMinor !== "number" || !Number.isFinite(amountMinor)) {
    return fallbackNumber(0) + " " + currency;
  }
  const major = amountMinor / 100;
  try {
    return new Intl.NumberFormat("ru-RU", {
      style: "currency",
      currency,
      maximumFractionDigits: 2,
    }).format(major);
  } catch {
    const sign = major < 0 ? "-" : "";
    return `${sign}${major.toFixed(2)} ${currency}`;
  }
}

export function formatSignedMinor(amountMinor: number | undefined, currency: string): string {
  if (typeof amountMinor !== "number" || !Number.isFinite(amountMinor)) {
    return fallbackNumber(0) + " " + currency;
  }
  const sign = amountMinor > 0 ? "+" : "";
  return sign + formatMinor(amountMinor, currency);
}

export function formatPercent(value: number | undefined, withSign = false): string {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return "—";
  }
  const sign = withSign && value > 0 ? "+" : "";
  return `${sign}${value.toFixed(2)}%`;
}

export function formatQty(qty: number | undefined): string {
  if (typeof qty !== "number" || !Number.isFinite(qty)) {
    return "—";
  }
  try {
    return new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(qty);
  } catch {
    return qty.toFixed(2);
  }
}
