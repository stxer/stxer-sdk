import {
  ClarityVersion,
  deserializeTransaction,
  PayloadType,
} from '@stacks/transactions';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CLARITY_VERSIONS,
  clarityVersionFromName,
  defaultClarityVersionForEpoch,
  EPOCHS,
  epochNameForId,
  epochRowAtBurnHeight,
  isUnknownEpoch,
  LATEST_CLARITY_VERSION,
  LATEST_EPOCH,
  parseEpochId,
} from './epochs';
import { clarityVersionToNumber, SimulationBuilder } from './simulation';
import { buildUnsignedContractDeployHex } from './transaction';

/**
 * Offline: `fetch` is stubbed. The builder's job is the bytes it submits, so
 * these tests capture the steps body posted to the simulator and decode it.
 */
// ts-clarity's richFetch carries its own node-fetch; route it through the
// global so one stub sees every request.
vi.mock('ts-clarity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ts-clarity')>()),
  richFetch: (url: string, init?: RequestInit) => globalThis.fetch(url, init),
}));

const SENDER = 'SP2V3J7G42E8ZD1YPK6G6295EQ1EGZMPGDZQSRDWT';
const NODE = 'http://node.test';
const API = 'http://api.test';

const POX_EPOCHS = [
  { epoch_id: 'Epoch34', start_height: 900, end_height: 1000 },
  { epoch_id: 'Epoch40', start_height: 1000, end_height: 2000 },
  { epoch_id: 'Epoch41', start_height: 2000, end_height: 9_999_999 },
];

interface Captured {
  steps: Record<string, unknown>[];
  poxCalls: number;
}

function stubNetwork(burnHeight: number | undefined, pox = POX_EPOCHS) {
  const captured: Captured = { steps: [], poxCalls: 0 };
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/extended/v1/block/by_height/')) {
        return json({
          height: 100,
          hash: `0x${'ab'.repeat(32)}`,
          index_block_hash: `0x${'cd'.repeat(32)}`,
          burn_block_height: burnHeight,
        });
      }
      if (url.includes('/v2/accounts/')) return json({ nonce: 7 });
      if (url.endsWith('/v2/pox')) {
        captured.poxCalls++;
        return json({ epochs: pox });
      }
      if (url.endsWith('/devtools/v2/simulations')) return json({ id: 'sim' });
      if (url.endsWith('/devtools/v2/simulations/sim')) {
        captured.steps = JSON.parse(String(init?.body)).steps;
        return json({ steps: [] });
      }
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
  return captured;
}

const builder = () =>
  SimulationBuilder.new({ apiEndpoint: API, stacksNodeAPI: NODE })
    .useBlockHeight(100)
    .withSender(SENDER);

const decodeTx = (step: Record<string, unknown>) =>
  deserializeTransaction(step.Transaction as string);

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('contract deploy versioning', () => {
  it('sends an unversioned SmartContract when no version is given', async () => {
    const captured = stubNetwork(2500);
    await builder()
      .addContractDeploy({ contract_name: 'c', source_code: '(+ 1 2)' })
      .run();
    const tx = decodeTx(captured.steps[0]);
    expect(tx.payload.payloadType).toBe(PayloadType.SmartContract);
    expect('clarityVersion' in tx.payload).toBe(false);
  });

  it('passes an explicit version through as VersionedSmartContract', async () => {
    const captured = stubNetwork(1500);
    await builder()
      .addContractDeploy({
        contract_name: 'c',
        source_code: '(+ 1 2)',
        clarity_version: ClarityVersion.Clarity5,
      })
      .run();
    const tx = decodeTx(captured.steps[0]);
    expect(tx.payload.payloadType).toBe(PayloadType.VersionedSmartContract);
    expect((tx.payload as { clarityVersion: number }).clarityVersion).toBe(5);
  });

  it('accepts Clarity 7 as a plain number', async () => {
    const captured = stubNetwork(2500);
    await builder()
      .addContractDeploy({
        contract_name: 'c',
        source_code: '(+ 1 2)',
        clarity_version: 7,
      })
      .run();
    // @stacks/transactions 7.8.0 serializes 7 but cannot read it back, so
    // check the payload bytes: type 0x06 (versioned), version 0x07, then the
    // length-prefixed name "c".
    const hex = captured.steps[0].Transaction as string;
    expect(hex).toContain('0607' + '01' + '63');
    expect(() => decodeTx(captured.steps[0])).toThrow(/ClarityVersion: 7/);
  });

  it('treats an explicit undefined version as unversioned', async () => {
    const captured = stubNetwork(2500);
    await builder()
      .addContractDeploy({
        contract_name: 'c',
        source_code: '(+ 1 2)',
        clarity_version: undefined,
      })
      .run();
    expect(decodeTx(captured.steps[0]).payload.payloadType).toBe(
      PayloadType.SmartContract,
    );
  });
});

describe('buildUnsignedContractDeployHex', () => {
  const build = (clarityVersion?: ClarityVersion) =>
    buildUnsignedContractDeployHex({
      sender: SENDER,
      contractName: 'c',
      sourceCode: '(+ 1 2)',
      nonce: 0,
      clarityVersion,
    });

  it('is unversioned unless a version is given', async () => {
    expect(deserializeTransaction(await build()).payload.payloadType).toBe(
      PayloadType.SmartContract,
    );
    const versioned = deserializeTransaction(
      await build(ClarityVersion.Clarity6),
    );
    expect(versioned.payload.payloadType).toBe(
      PayloadType.VersionedSmartContract,
    );
  });
});

describe('SetContractCode version', () => {
  const setCode = (b: SimulationBuilder, v?: ClarityVersion | 7) =>
    b.addSetContractCode({
      contract_id: `${SENDER}.c`,
      source_code: '(+ 1 2)',
      clarity_version: v,
    });

  it.each([
    [950, 5],
    [1500, 6],
    [2500, 7],
  ])('defaults to the epoch default at burn height %i', async (h, want) => {
    const captured = stubNetwork(h);
    await setCode(builder()).run();
    expect(captured.steps[0]).toEqual({
      SetContractCode: [`${SENDER}.c`, '(+ 1 2)', want],
    });
  });

  it('reads /v2/pox once for several steps', async () => {
    const captured = stubNetwork(2500);
    await setCode(setCode(builder())).run();
    expect(captured.poxCalls).toBe(1);
    expect(captured.steps).toHaveLength(2);
  });

  it('keeps an explicit version and does not read /v2/pox', async () => {
    const captured = stubNetwork(2500);
    await setCode(builder(), ClarityVersion.Clarity3).run();
    expect(captured.steps[0]).toEqual({
      SetContractCode: [`${SENDER}.c`, '(+ 1 2)', 3],
    });
    expect(captured.poxCalls).toBe(0);
  });

  it('maps a future epoch to the newest known default', async () => {
    const captured = stubNetwork(2500, [
      { epoch_id: 'Epoch42', start_height: 0, end_height: 9_999_999 },
    ]);
    await setCode(builder()).run();
    expect(captured.steps[0]).toEqual({
      SetContractCode: [`${SENDER}.c`, '(+ 1 2)', LATEST_CLARITY_VERSION],
    });
  });

  it('falls back to Clarity 6 with a warning when the epoch is unknown', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const captured = stubNetwork(undefined);
    await setCode(builder()).run();
    expect(captured.steps[0]).toEqual({
      SetContractCode: [`${SENDER}.c`, '(+ 1 2)', 6],
    });
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('clarityVersionToNumber', () => {
  it('accepts 1..7', () => {
    for (let v = 1; v <= 7; v++) expect(clarityVersionToNumber(v)).toBe(v);
  });
  it('throws instead of guessing', () => {
    expect(() => clarityVersionToNumber(0)).toThrow(/Unknown Clarity version/);
    expect(() => clarityVersionToNumber(8)).toThrow(/Unknown Clarity version/);
    expect(() => clarityVersionToNumber(1.5)).toThrow();
  });
});

describe('epoch tables', () => {
  it('gives the upstream default_for_epoch table', () => {
    const table = Object.fromEntries(
      EPOCHS.map((e) => [e.name, defaultClarityVersionForEpoch(e.name)]),
    );
    expect(table).toEqual({
      Epoch10: 1,
      Epoch20: 1,
      Epoch2_05: 1,
      Epoch21: 2,
      Epoch22: 2,
      Epoch23: 2,
      Epoch24: 2,
      Epoch25: 2,
      Epoch30: 3,
      Epoch31: 3,
      Epoch32: 3,
      Epoch33: 4,
      Epoch34: 5,
      Epoch40: 6,
      Epoch41: 7,
    });
  });

  it('knows 4.1 and Clarity 7', () => {
    expect(parseEpochId('Epoch41')).toBe(0x04001);
    expect(LATEST_EPOCH.name).toBe('Epoch41');
    expect(CLARITY_VERSIONS[CLARITY_VERSIONS.length - 1]).toBe('Clarity7');
    expect(LATEST_CLARITY_VERSION).toBe(7);
  });

  it('has strictly increasing ids', () => {
    for (let i = 1; i < EPOCHS.length; i++) {
      expect(EPOCHS[i].id).toBeGreaterThan(EPOCHS[i - 1].id);
    }
  });

  it('derives the id of an unknown epoch without throwing', () => {
    expect(parseEpochId('Epoch42')).toBe(0x04002);
    expect(parseEpochId('Epoch50')).toBe(0x05000);
    expect(isUnknownEpoch('Epoch42')).toBe(true);
    expect(isUnknownEpoch('Epoch41')).toBe(false);
    expect(parseEpochId('nonsense')).toBeUndefined();
    expect(parseEpochId('Epoch26')).toBeUndefined();
    expect(epochNameForId(0x04002)).toBe('Epoch42');
    expect(epochNameForId(0x02005)).toBe('Epoch2_05');
    expect(epochNameForId(0x02003)).toBeUndefined();
  });

  it('maps future epochs to the newest default and garbage to undefined', () => {
    expect(defaultClarityVersionForEpoch('Epoch42')).toBe(7);
    expect(defaultClarityVersionForEpoch(0x04001)).toBe(7);
    expect(defaultClarityVersionForEpoch('nonsense')).toBeUndefined();
    expect(
      defaultClarityVersionForEpoch(Number.POSITIVE_INFINITY),
    ).toBeUndefined();
    expect(defaultClarityVersionForEpoch(0x04001 + 0.5)).toBeUndefined();
  });

  it('parses Clarity version names tolerantly', () => {
    expect(clarityVersionFromName('Clarity7')).toBe(7);
    expect(clarityVersionFromName('Clarity8')).toBe(8);
    expect(clarityVersionFromName('clarity7')).toBeUndefined();
  });

  it('finds the /v2/pox row for a burn height', () => {
    expect(epochRowAtBurnHeight(POX_EPOCHS, 999)?.epoch_id).toBe('Epoch34');
    expect(epochRowAtBurnHeight(POX_EPOCHS, 1000)?.epoch_id).toBe('Epoch40');
    expect(epochRowAtBurnHeight(POX_EPOCHS, 5)).toBeUndefined();
  });
});
