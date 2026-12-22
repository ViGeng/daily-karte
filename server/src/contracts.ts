import type { Card, Entry } from 'daily-karte';

export const tools = ['list_cards', 'record_activity', 'get_summary', 'get_period_summary'] as const;
export type Tool = typeof tools[number];
export type Action = Tool | 'merge_activity';
export type Decision = 'allow' | 'ask' | 'deny';
export type Principal = {
  uid: string;
  linkId?: string;
  clientId: string;
  scopes: readonly string[];
  policy?: Partial<Record<Action, Decision>>;
  summaryTodayOnly?: boolean;
  currentWeekOnly?: boolean;
};
export const scopes: Record<Action, string> = {
  list_cards: 'cards:read',
  record_activity: 'activities:write',
  merge_activity: 'activities:merge',
  get_summary: 'summary:read',
  get_period_summary: 'reports:read',
};
export type Failure = 'INVALID_INPUT' | 'NOT_FOUND' | 'DENIED' | 'APPROVAL_REQUIRED'
  | 'ACTIVITY_OVERLAP'
  | 'CONFLICT' | 'PREVIEW_REQUIRED' | 'LIMIT_EXCEEDED' | 'UNAVAILABLE' | 'UNAUTHENTICATED';

export class ServiceError extends Error {
  readonly code: Failure;
  constructor(code: Failure) {
    super(code);
    this.code = code;
  }
}

export type Day = { date: string; from: number; until: number };
export const dailyEntryLimit = 400;
export type Capture = {
  operationId: string;
  cardId: string;
  endTime?: string;
  durationMinutes?: number | null;
  note?: string;
};
export type Change = { entry: Entry; before: Entry[] };
export type Receipt = { entryId: string; merged: boolean };
export type Write = {
  uid: string;
  linkId?: string;
  operationId: string;
  fingerprint: string;
  cardId: string;
  day: Day;
  prepare: (card: Card, entries: Entry[]) => Change;
};
export interface Journal {
  cards(uid: string): Promise<Card[]>;
  summary(uid: string, day: Day): Promise<{ count: number; totalMinutes: number }>;
  record(write: Write): Promise<Receipt>;
}
export type Seed = { cards: Card[]; entries: Entry[] };
export type Review = { action: Action; arguments: Record<string, unknown> };
export interface Approvals {
  consume(caller: Principal, request: Review, signal?: AbortSignal): boolean | Promise<boolean>;
}
export interface Identity {
  verify(authorization: string | undefined): Promise<Principal>;
}
