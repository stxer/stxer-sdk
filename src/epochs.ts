/**
 * Epoch and Clarity version tables shared by stxer clients.
 *
 * Heights are not here on purpose: they differ per network and come from the
 * node's `/v2/pox` at run time. What lives here is static per stacks-core
 * release: epoch names, their numeric ids, and the Clarity version a contract
 * gets when it is deployed without one (upstream
 * `ClarityVersion::default_for_epoch`).
 *
 * Parsing is tolerant: a node that is newer than this table reports an epoch
 * we do not know yet, and that must not take a client down. Unknown
 * `EpochMN` names with M >= 3 get the id `(M << 12) | N`, which is how
 * stacks-core numbers every epoch since 3.0.
 *
 * No imports: this module is used in browsers and workers too.
 */

export interface EpochInfo {
  readonly name: string;
  readonly id: number;
  readonly defaultClarityVersion: number;
}

const EPOCH_ROWS = [
  { name: 'Epoch10', id: 0x01000, defaultClarityVersion: 1 },
  { name: 'Epoch20', id: 0x02000, defaultClarityVersion: 1 },
  { name: 'Epoch2_05', id: 0x02005, defaultClarityVersion: 1 },
  { name: 'Epoch21', id: 0x0200a, defaultClarityVersion: 2 },
  { name: 'Epoch22', id: 0x0200f, defaultClarityVersion: 2 },
  { name: 'Epoch23', id: 0x02014, defaultClarityVersion: 2 },
  { name: 'Epoch24', id: 0x02019, defaultClarityVersion: 2 },
  { name: 'Epoch25', id: 0x0201a, defaultClarityVersion: 2 },
  { name: 'Epoch30', id: 0x03000, defaultClarityVersion: 3 },
  { name: 'Epoch31', id: 0x03001, defaultClarityVersion: 3 },
  { name: 'Epoch32', id: 0x03002, defaultClarityVersion: 3 },
  { name: 'Epoch33', id: 0x03003, defaultClarityVersion: 4 },
  { name: 'Epoch34', id: 0x03004, defaultClarityVersion: 5 },
  { name: 'Epoch40', id: 0x04000, defaultClarityVersion: 6 },
  { name: 'Epoch41', id: 0x04001, defaultClarityVersion: 7 },
] as const;

/** Every epoch this release knows, oldest first. */
export const EPOCHS: readonly EpochInfo[] = EPOCH_ROWS;

export type KnownEpochName = (typeof EPOCH_ROWS)[number]['name'];

export const LATEST_EPOCH: EpochInfo = EPOCH_ROWS[EPOCH_ROWS.length - 1];

export const CLARITY_VERSIONS = [
  'Clarity1',
  'Clarity2',
  'Clarity3',
  'Clarity4',
  'Clarity5',
  'Clarity6',
  'Clarity7',
] as const;

export type KnownClarityVersionName = (typeof CLARITY_VERSIONS)[number];

/** Numeric Clarity version, 1..7. `@stacks/transactions`' enum stops at 6. */
export type ClarityVersionNumber = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export const LATEST_CLARITY_VERSION: ClarityVersionNumber = 7;

const EPOCH_BY_NAME: ReadonlyMap<string, EpochInfo> = new Map(
  EPOCHS.map((e) => [e.name, e]),
);
const EPOCH_BY_ID: ReadonlyMap<number, EpochInfo> = new Map(
  EPOCHS.map((e) => [e.id, e]),
);

/** The table row for a known epoch name, or `undefined`. */
export function epochInfo(name: string): EpochInfo | undefined {
  return EPOCH_BY_NAME.get(name);
}

/**
 * Numeric id of an epoch name. Known names come from the table; an unknown
 * `EpochMN` with M >= 3 is derived as `(M << 12) | N` (so `Epoch42` gives
 * 0x04002). Anything else gives `undefined`; this never throws.
 */
export function parseEpochId(name: string): number | undefined {
  const known = EPOCH_BY_NAME.get(name);
  if (known) return known.id;
  const m = /^Epoch([3-9])(\d{1,3})$/.exec(name);
  if (!m) return undefined;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (minor > 0xfff) return undefined;
  return (major << 12) | minor;
}

/** Epoch name for a numeric id. Unknown ids >= 3.0 give `EpochMN`. */
export function epochNameForId(id: number): string | undefined {
  const known = EPOCH_BY_ID.get(id);
  if (known) return known.name;
  if (!Number.isInteger(id) || id < 0x03000) return undefined;
  return `Epoch${id >> 12}${id & 0xfff}`;
}

/** True when the epoch name is not in this release's table. */
export function isUnknownEpoch(name: string): boolean {
  return !EPOCH_BY_NAME.has(name);
}

/**
 * The Clarity version a contract gets when it is deployed in `epoch` without
 * a version. Accepts a name or a numeric id. An epoch later than the newest
 * one in the table gets the newest default (the best guess until the table
 * learns the epoch); an unparseable name gives `undefined`.
 */
export function defaultClarityVersionForEpoch(
  epoch: string | number,
): number | undefined {
  const id = typeof epoch === 'number' ? epoch : parseEpochId(epoch);
  if (id === undefined || !Number.isInteger(id)) return undefined;
  const known = EPOCH_BY_ID.get(id);
  if (known) return known.defaultClarityVersion;
  if (id > LATEST_EPOCH.id) return LATEST_EPOCH.defaultClarityVersion;
  return undefined;
}

/** `'Clarity7'` -> 7. Tolerant: any `ClarityN` parses, others give `undefined`. */
export function clarityVersionFromName(name: string): number | undefined {
  const m = /^Clarity(\d{1,2})$/.exec(name);
  if (!m) return undefined;
  const n = Number(m[1]);
  return n >= 1 ? n : undefined;
}

/** 7 -> `'Clarity7'`. */
export function clarityVersionName(version: number): string {
  return `Clarity${version}`;
}

/** One row of the node's `/v2/pox` `epochs` array. */
export interface PoxEpochRow {
  epoch_id: string;
  start_height: number;
  end_height: number;
}

/**
 * The `/v2/pox` row whose `[start_height, end_height)` holds `burnHeight`,
 * or `undefined` when none does. The name is returned as the node sent it,
 * known to this table or not.
 */
export function epochRowAtBurnHeight<T extends PoxEpochRow>(
  epochs: readonly T[],
  burnHeight: number,
): T | undefined {
  return epochs.find(
    (e) => burnHeight >= e.start_height && burnHeight < e.end_height,
  );
}
