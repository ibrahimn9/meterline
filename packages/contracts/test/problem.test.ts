import { describe, expect, it } from 'vitest';

import { ingestProblem } from '../src/index.ts';

describe('ingestProblem (RFC 9457, LLD 6 §1)', () => {
  it('builds the problem body with a stable code and the request id', () => {
    expect(ingestProblem('rate_limited', 'req_1', 'retry in 2 s')).toEqual({
      type: 'https://meterline.ibrahimhamdani.dev/docs/errors/rate_limited',
      title: 'Rate limit exceeded',
      status: 429,
      detail: 'retry in 2 s',
      code: 'rate_limited',
      request_id: 'req_1',
    });
  });

  it('leaves detail out when there is none', () => {
    expect(ingestProblem('unauthorized', 'req_2')).not.toHaveProperty('detail');
  });
});
