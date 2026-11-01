"use client";

import { useState } from "react";
import { SERIES, fmtInt, quote } from "./series";
import { MAX_INPUT, TERMS } from "./vault";

/**
 * The vault's one piece of state and everything derived from it, shared
 * by both editions' instruments so the classic card and the new vision's
 * trajectory can never quote different numbers for the same input.
 */
export function useVaultQuote() {
  const [termIndex, setTermIndex] = useState(0);
  const [amount, setAmount] = useState<number>(SERIES.deposit);
  /* what is in the field while it has focus. Held apart from `amount`
     so a half-typed "1" is not immediately reformatted as "1", and so
     an empty field can stay empty instead of snapping back to a zero. */
  const [typing, setTyping] = useState<string | null>(null);

  const term = TERMS[termIndex];
  const priced = amount > 0;
  const over = amount > term.capacity;
  const payout = quote(amount, term.rate, term.days);
  const gain = payout - amount;
  /* the later date that would take this deposit, if there is one — the
     second half of "try a smaller amount, or a later date" */
  const laterIndex = TERMS.findIndex((t, i) => i > termIndex && amount <= t.capacity);

  const take = (v: number) => {
    setAmount(Math.min(MAX_INPUT, Math.max(0, v)));
    setTyping(null);
  };

  /* Digits only, formatted as you go. USDC has cents, but this is an
     example of a deposit rather than a payment form, and whole numbers
     keep the field from ever showing a caret parked after a decimal
     point it is about to reject. */
  const onType = (raw: string) => {
    const digits = raw.replace(/\D/g, "").slice(0, 12);
    const n = digits ? Math.min(MAX_INPUT, Number(digits)) : 0;
    setAmount(n);
    setTyping(digits ? fmtInt(n) : "");
  };

  /** the props the amount field takes, identical on both editions */
  const field = {
    value: typing ?? (priced ? fmtInt(amount) : ""),
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => onType(e.target.value),
    onFocus: () => setTyping(priced ? fmtInt(amount) : ""),
    onBlur: () => setTyping(null),
  };

  return { termIndex, setTermIndex, amount, term, priced, over, payout, gain, laterIndex, take, field };
}
