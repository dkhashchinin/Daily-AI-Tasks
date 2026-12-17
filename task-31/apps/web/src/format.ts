import type { Money } from "@investai/contracts";

const rubFormatter = new Intl.NumberFormat("ru-RU", {
  style: "currency",
  currency: "RUB",
  maximumFractionDigits: 2,
});

const signedFormatter = new Intl.NumberFormat("ru-RU", {
  maximumFractionDigits: 2,
  minimumFractionDigits: 2,
});

const percentFormatter = new Intl.NumberFormat("ru-RU", {
  maximumFractionDigits: 2,
  minimumFractionDigits: 2,
});

export function formatMoney(money: Money): string {
  return rubFormatter.format(money.amountMinor / 100);
}

export function formatSignedMoney(money: Money): string {
  const prefix = money.amountMinor > 0 ? "+" : money.amountMinor < 0 ? "−" : "";
  return `${prefix}${rubFormatter.format(Math.abs(money.amountMinor) / 100)}`;
}

export function formatPercent(value: number): string {
  return `${percentFormatter.format(value)}%`;
}

export function formatSignedPercent(value: number): string {
  const prefix = value > 0 ? "+" : value < 0 ? "−" : "";
  return `${prefix}${percentFormatter.format(Math.abs(value))}%`;
}

export function formatQuantity(quantity: number): string {
  return new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 6 }).format(quantity);
}

export function formatPrice(money: Money): string {
  return new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(money.amountMinor / 100);
}

export const profitToneClass = (value: number): string =>
  value > 0 ? "text-emerald-400" : value < 0 ? "text-rose-400" : "text-slate-400";
