import {describe, expect, it} from 'vitest';

import {EndpointScheduler} from './scheduler.js';

describe('EndpointScheduler', () => {
  it('serialises concurrent requests on the same endpoint by default', async () => {
    const scheduler = new EndpointScheduler({defaultMaxConcurrent: 1});
    const order: string[] = [];

    const release1 = await scheduler.acquire('http://127.0.0.1:8080/v1');
    order.push('start-1');
    expect(scheduler.pending('http://127.0.0.1:8080/v1')).toEqual({
      active: 1,
      queued: 0,
    });

    const p2 = scheduler.acquire('http://127.0.0.1:8080/v1').then((rel) => {
      order.push('start-2');
      return rel;
    });
    expect(scheduler.pending('http://127.0.0.1:8080/v1')).toEqual({
      active: 1,
      queued: 1,
    });

    // Different endpoint runs immediately without waiting
    const releaseOther = await scheduler.acquire('http://127.0.0.1:8081/v1');
    order.push('start-other');
    releaseOther();

    release1();
    const release2 = await p2;
    release2();

    expect(order).toEqual(['start-1', 'start-other', 'start-2']);
    expect(scheduler.pending('http://127.0.0.1:8080/v1')).toEqual({
      active: 0,
      queued: 0,
    });
  });

  it('rejects cleanly when aborted while waiting in the queue without leaking slots', async () => {
    const scheduler = new EndpointScheduler({defaultMaxConcurrent: 1});
    const release1 = await scheduler.acquire('http://127.0.0.1:8080/v1');

    const controller = new AbortController();
    const p2 = scheduler.acquire('http://127.0.0.1:8080/v1', {
      signal: controller.signal,
    });
    expect(scheduler.pending('http://127.0.0.1:8080/v1').queued).toBe(1);

    controller.abort();
    await expect(p2).rejects.toThrow(/aborted/i);
    expect(scheduler.pending('http://127.0.0.1:8080/v1').queued).toBe(0);

    release1();
    expect(scheduler.pending('http://127.0.0.1:8080/v1')).toEqual({
      active: 0,
      queued: 0,
    });
  });
});
