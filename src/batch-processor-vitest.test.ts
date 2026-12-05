import { Cl, cvToString, serializeCV } from '@stacks/transactions';
import { afterEach, describe, expect, it, vi } from 'vitest';

// From the package entry on purpose: the README documents
// `import { BatchProcessor } from 'stxer'`.
import { BatchProcessor, type BatchRequest } from './index';

const ADDRESS = 'SP2V3J7G42E8ZD1YPK6G6295EQ1EGZMPGDZQSRDWT';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('BatchProcessor', () => {
  it('is exported from the package entry', () => {
    expect(typeof BatchProcessor).toBe('function');
  });

  it('sends the reads queued within the delay as one batch', async () => {
    const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) => {
      return new Response(
        JSON.stringify({
          index_block_hash: 'ab'.repeat(32),
          vars: [{ Ok: serializeCV(Cl.uint(1)) }, { Err: 'no such variable' }],
          maps: [],
          readonly: [{ Ok: serializeCV(Cl.bool(true)) }],
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const processor = new BatchProcessor({
      stxerAPIEndpoint: 'http://api.test',
      batchDelayMs: 1,
    });
    const variable = (variableName: string): BatchRequest => ({
      mode: 'variable',
      contractAddress: ADDRESS,
      contractName: 'c',
      variableName,
    });
    const [a, b, c] = await Promise.allSettled([
      processor.read(variable('a')),
      processor.read(variable('b')),
      processor.read({
        mode: 'readonly',
        contractAddress: ADDRESS,
        contractName: 'c',
        functionName: 'f',
        functionArgs: [],
      }),
    ]);

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('http://api.test/sidecar/v2/batch');
    const body = JSON.parse(String(init?.body));
    expect(body.vars.map((v: string[]) => v[1])).toEqual(['a', 'b']);
    expect(body.readonly).toHaveLength(1);

    expect(a.status === 'fulfilled' && cvToString(a.value)).toBe('u1');
    expect(b.status === 'rejected' && b.reason.message).toBe(
      'no such variable',
    );
    expect(c.status === 'fulfilled' && cvToString(c.value)).toBe('true');
  });
});
