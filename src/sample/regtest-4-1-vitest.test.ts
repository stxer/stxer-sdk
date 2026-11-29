/**
 * Epoch 4.1 against a regtest stack (stacks-node 4.1.0, the 4.1 debug
 * simulator and stxer-api). Skipped unless `STXER_REGTEST=1`.
 *
 *   STXER_REGTEST=1 \
 *   STXER_API=http://127.0.0.1:<stxer-api port> \
 *   STACKS_NODE=http://127.0.0.1:<node RPC port> \
 *   pnpm vitest run --project live src/sample/regtest-4-1-vitest.test.ts
 *
 * `STXER_API` serves `/devtools/v2/simulations*` and `/contracts:parse`;
 * `STACKS_NODE` is plain node RPC (`/v2/info`, `/v2/pox`).
 * `REGTEST_SENDER` sets the deployer. The simulator does not check
 * signatures, but the sender must hold STX to pay the fee, so pick a
 * funded account of the stack (the default is not funded on a fresh
 * regtest chain). `REGTEST_PIN=<stacks height>:<block hash>` starts the
 * session at that block instead of the tip.
 *
 * What it checks:
 * - in a session that starts before 4.1: an unversioned and a versioned
 *   deploy both succeed, and still do after an `AdvanceBlocks` past the
 *   4.1 activation height, because the simulator keeps a session in the
 *   epoch it started in;
 * - in a session that starts in 4.1: the unversioned deploy succeeds, the
 *   versioned one is rejected, as the chain rejects it;
 * - a contract parsed at the 4.1 tip is Clarity 7 / Epoch41.
 *
 * So the 4.1 half needs a tip in 4.1; the 4.0 half needs a tip in 4.0 or
 * a `REGTEST_PIN` at a 4.0 block.
 */
import { ClarityVersion } from '@stacks/transactions';
import { describe, expect, it } from 'vitest';
import {
  buildUnsignedContractDeployHex,
  createSimulationSession,
  epochRowAtBurnHeight,
  getNonce,
  getSimulationTip,
  type PoxEpochRow,
  parseContract,
  type SimulationStepResult,
  simulationBatchReads,
  submitSimulationSteps,
} from '..';

const ON = process.env.STXER_REGTEST === '1';
const API = process.env.STXER_API ?? '';
const NODE = process.env.STACKS_NODE ?? '';
const SENDER =
  process.env.REGTEST_SENDER ?? 'ST1PQHQKV0RJXZFY1DGX8MNSNYVE3VGZJSRTPGZGM';
const PIN = process.env.REGTEST_PIN;
const api = { stxerApi: API };

const scenario = ON ? describe : describe.skip;

// No builtin changed in 4.1, so any contract will do; this one is plain.
const SOURCE = '(define-read-only (answer) (ok u41))';

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return (await r.json()) as T;
}

interface NodeInfo {
  stacks_tip_height: number;
  stacks_tip: string;
  burn_block_height: number;
}

async function chainState() {
  const info = await getJson<NodeInfo>(`${NODE}/v2/info`);
  const pox = await getJson<{ epochs: PoxEpochRow[] }>(`${NODE}/v2/pox`);
  const e41 = pox.epochs.find((e) => e.epoch_id === 'Epoch41');
  const tipEpoch = epochRowAtBurnHeight(pox.epochs, info.burn_block_height);
  return { info, e41, tipEpoch };
}

function txOutcome(step: SimulationStepResult): 'ok' | string {
  if (!('Transaction' in step))
    return `not a transaction: ${JSON.stringify(step)}`;
  const t = step.Transaction;
  if ('Err' in t) return t.Err;
  if (t.Ok.vm_error != null) return t.Ok.vm_error;
  return 'ok';
}

scenario('epoch 4.1 on regtest', () => {
  it('deploys unversioned in every epoch, versioned only before 4.1', async () => {
    const { info, e41, tipEpoch } = await chainState();
    expect(e41, '/v2/pox has no Epoch41 row').toBeDefined();
    const [pinHeight, pinHash] = PIN?.split(':') ?? [];
    if (PIN != null) {
      expect(
        /^\d+:(0x)?[0-9a-f]{64}$/i.test(PIN),
        'REGTEST_PIN must be <stacks height>:<block hash>',
      ).toBe(true);
    }
    const session = await createSimulationSession(
      {
        block_height: pinHeight ? Number(pinHeight) : info.stacks_tip_height,
        block_hash: (pinHash ?? info.stacks_tip).replace(/^0x/, ''),
        skip_tracing: true,
      },
      api,
    );
    const start = await getSimulationTip(session, api);
    console.log(
      `[regtest] tip burn ${info.burn_block_height} in ${tipEpoch?.epoch_id}, ` +
        `session at burn ${start.burn_height}, 4.1 starts at ${e41?.start_height}`,
    );
    // Without a pin the session is at the tip or later, so a tip in 4.1
    // cannot fall through to the 4.0 half.
    if (PIN == null) {
      expect(start.burn_height).toBeGreaterThanOrEqual(info.burn_block_height);
    }
    const balance = (
      await simulationBatchReads(session, { stx: [SENDER] }, api)
    ).stx?.[0];
    expect(
      balance != null && 'Ok' in balance && BigInt(balance.Ok) > 0n,
      `${SENDER} holds no STX at the session's block; set REGTEST_SENDER to a funded account`,
    ).toBe(true);
    let n = Number(await getNonce(session, SENDER, api));
    const deploy = (name: string, clarityVersion?: ClarityVersion | 7) =>
      buildUnsignedContractDeployHex({
        sender: SENDER,
        contractName: name,
        sourceCode: SOURCE,
        nonce: n++,
        network: 'testnet',
        clarityVersion,
      });
    const submit = async (
      steps: Parameters<typeof submitSimulationSteps>[1]['steps'],
    ) => (await submitSimulationSteps(session, { steps }, api)).steps;

    const before41 = e41 != null && start.burn_height < e41.start_height;
    if (before41) {
      const [unversioned, versioned] = await submit([
        { Transaction: await deploy('pre41-unversioned') },
        {
          Transaction: await deploy('pre41-versioned', ClarityVersion.Clarity6),
        },
      ]);
      expect(txOutcome(unversioned)).toBe('ok');
      expect(txOutcome(versioned)).toBe('ok');

      const [advanced] = await submit([
        {
          AdvanceBlocks: {
            bitcoin_blocks:
              (e41 as PoxEpochRow).start_height - start.burn_height + 1,
            stacks_blocks_per_bitcoin: 1,
          },
        },
      ]);
      expect(advanced).toHaveProperty('AdvanceBlocks.Ok');
      const advancedTip = await getSimulationTip(session, api);
      expect(advancedTip.burn_height).toBeGreaterThanOrEqual(
        (e41 as PoxEpochRow).start_height,
      );

      // The session stays in the epoch it started in, past the 4.1 height.
      const [advancedVersioned] = await submit([
        {
          Transaction: await deploy(
            'pre41-advanced-versioned',
            ClarityVersion.Clarity6,
          ),
        },
      ]);
      expect(txOutcome(advancedVersioned)).toBe('ok');
      console.log(
        '[regtest] session started before 4.1: the 4.1 deploys need a tip in 4.1',
      );
      return;
    }

    const [unversioned] = await submit([
      { Transaction: await deploy('post41-unversioned') },
    ]);
    expect(txOutcome(unversioned)).toBe('ok');

    // A rejected transaction does not use its nonce.
    const [versioned] = await submit([
      {
        Transaction: await deploy('post41-versioned', ClarityVersion.Clarity6),
      },
    ]);
    n--;
    expect(txOutcome(versioned)).not.toBe('ok');
    console.log(`[regtest] versioned deploy in 4.1: ${txOutcome(versioned)}`);
  }, 120_000);

  it('parses a contract at a 4.1 tip as Clarity 7', async () => {
    const { tipEpoch } = await chainState();
    if (tipEpoch?.epoch_id !== 'Epoch41') {
      console.log(
        `[regtest] tip in ${tipEpoch?.epoch_id}: parsing as Epoch41 explicitly`,
      );
    }
    const defaults = await parseContract({
      sourceCode: SOURCE,
      contractId: `${SENDER}.parse-41`,
      stxerApi: API,
    });
    const explicit = await parseContract({
      sourceCode: SOURCE,
      contractId: `${SENDER}.parse-41`,
      clarityVersion: '7',
      epoch: 'Epoch41',
      stxerApi: API,
    });
    expect(explicit.expressions.length).toBeGreaterThan(0);
    if (tipEpoch?.epoch_id === 'Epoch41') {
      expect(defaults).toEqual(explicit);
    }
  }, 60_000);
});
