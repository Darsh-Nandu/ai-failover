import type { Verdict } from '../limits/algorithms.ts';
import type { Rule } from '../limits/rules.ts';

/** One rule for one key, and what the request wants from it. */
export interface Ask {
  key: string;
  rule: Rule;
  cost: number;
  /** Names this request, so that its place can be given back. */
  id: string;
}

/** Corrects an earlier ask, by `delta` more or less. */
export interface Change extends Omit<Ask, 'cost'> {
  /** When the request was counted, as the store returned it. */
  at: number;
  delta: number;
}

export interface Taken {
  /** The time by the clock of the store. */
  at: number;
  verdicts: Verdict[];
}

/** Where the counters live. Each call has to be one step that nothing can come between. */
export interface Store {
  /** Takes from all rules, or from none when one of them refuses or `dry` is true. */
  take(asks: Ask[], dry: boolean): Promise<Taken>;
  amend(changes: Change[]): Promise<void>;
  /** Forgets everything about these keys. */
  reset(keys: string[]): Promise<void>;
}
