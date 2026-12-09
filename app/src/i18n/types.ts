import type { de } from "./de";

/** Plural forms, chosen by the `count` parameter (`one` for exactly one). */
export interface Plural {
  one: string;
  other: string;
}

export type Message = string | Plural;

/** All message keys; de.ts is the reference. */
export type MessageKey = keyof typeof de;

/** Shape every locale must have: same keys, and plural pairs where German has them. */
export type Messages = { [K in MessageKey]: (typeof de)[K] extends string ? string : Plural };

export type Params = Record<string, string | number>;
