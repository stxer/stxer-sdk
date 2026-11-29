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
 * `STACKS_NODE` is plain node RPC (`/v2/info`, `/v2/pox`, `/v2/accounts`).
 * `REGTEST_SENDER` overrides the deployer (any address works: the
 * simulator does not check signatures, it only needs the nonce).
 *
 * What it checks:
 * - before 4.1: an unversioned and a versioned deploy both succeed;
 * - after 4.1: the unversioned deploy succeeds, the versioned one is
 *   rejected, as the chain rejects it;
 * - a contract parsed at the 4.1 tip is Clarity 7 / Epoch41.
 *
 * "Before" runs when the tip is still in 4.0, and then crosses into 4.1
 * with an `AdvanceBlocks` step in the same session. With the tip already
 * in 4.1, "before" is skipped unless the stack was started earlier.
 */
import { ClarityVersion } from '@stacks/transactions';
import { describe, expect, it } from 'vitest';
import {
  buildUnsignedContractDeployHex,
  createSimulationSession,
  epochRowAtBurnHeight,
  type PoxEpochRow,
  parseContract,
  type SimulationStepResult,
  submitSimulationSteps,
} from '..';

const ON = process.env.STXER_REGTEST === '1';
const API = process.env.STXER_API ?? '';
const NODE = process.env.STACKS_NODE ?? '';
const SENDER =
  process.env.REGTEST_SENDER ?? 'ST1PQHQKV0RJXZFY1DGX8MNSNYVE3VGZJSRTPGZGM';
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
  const account = await getJson<{ nonce: number }>(
    `${NODE}/v2/accounts/${SENDER}?proof=0`,
  );
  return { info, e41, tipEpoch, nonce: account.nonce };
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
    const { info, e41, tipEpoch, nonce } = await chainState();
    expect(e41, '/v2/pox has no Epoch41 row').toBeDefined();
    console.log(
      `[regtest] tip burn ${info.burn_block_height} in ${tipEpoch?.epoch_id}, ` +
        `4.1 starts at ${e41?.start_height}`,
    );
    const session = await createSimulationSession(
      {
        block_height: info.stacks_tip_height,
        block_hash: info.stacks_tip.replace(/^0x/, ''),
        skip_tracing: true,
      },
      api,
    );
    let n = nonce;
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

    const before41 = e41 != null && info.burn_block_height < e41.start_height;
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
              (e41 as PoxEpochRow).start_height - info.burn_block_height + 1,
            stacks_blocks_per_bitcoin: 1,
          },
        },
      ]);
      expect(advanced).toHaveProperty('AdvanceBlocks.Ok');
    } else {
      console.log(
        '[regtest] tip already in 4.1: the pre-4.1 deploys are skipped',
      );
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
