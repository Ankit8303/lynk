import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { CircuitBreaker, CircuitOpenError, STATES } = require('../src/utils/circuitBreaker');
const { isPostgresInfraError } = require('../src/services/circuitBreakers');

describe('Phase 3 Unit Tests — Circuit Breaker State Machine', () => {
  it('transitions CLOSED -> OPEN -> HALF-OPEN -> CLOSED across failures and recovery probes', async () => {
    let clock = 1000;
    const breaker = new CircuitBreaker({
      name: 'test-dep',
      failureThreshold: 3,
      resetTimeoutMs: 5000,
      halfOpenMaxCalls: 2,
      callTimeoutMs: 500,
      now: () => clock,
    });

    expect(breaker.getState()).toBe(STATES.CLOSED);

    // 3 failures open the circuit
    for (let i = 0; i < 3; i++) {
      await expect(
        breaker.execute(async () => {
          throw new Error(`failure ${i + 1}`);
        })
      ).rejects.toThrow(`failure ${i + 1}`);
    }

    expect(breaker.getState()).toBe(STATES.OPEN);

    // Fast-fail while OPEN before resetTimeoutMs elapses
    let fnCalledWhileOpen = false;
    await expect(
      breaker.execute(async () => {
        fnCalledWhileOpen = true;
        return 'ok';
      })
    ).rejects.toBeInstanceOf(CircuitOpenError);
    expect(fnCalledWhileOpen).toBe(false);

    // Advance clock past recovery interval -> transitions to HALF-OPEN
    clock += 5000;
    expect(breaker.getState()).toBe(STATES.HALF_OPEN);

    // Probe 1 succeeds -> remains HALF-OPEN (halfOpenMaxCalls = 2)
    await expect(breaker.execute(async () => 'probe-1')).resolves.toBe('probe-1');
    expect(breaker.getState()).toBe(STATES.HALF_OPEN);

    // Probe 2 succeeds -> transitions back to CLOSED
    await expect(breaker.execute(async () => 'probe-2')).resolves.toBe('probe-2');
    expect(breaker.getState()).toBe(STATES.CLOSED);
    expect(breaker.getSnapshot().failureCount).toBe(0);
  });

  it('re-opens immediately from HALF-OPEN if a probe request fails', async () => {
    let clock = 1000;
    const breaker = new CircuitBreaker({
      name: 'test-reopen',
      failureThreshold: 2,
      resetTimeoutMs: 3000,
      halfOpenMaxCalls: 2,
      callTimeoutMs: 500,
      now: () => clock,
    });

    for (let i = 0; i < 2; i++) {
      await expect(breaker.execute(async () => { throw new Error('down'); })).rejects.toThrow('down');
    }
    expect(breaker.getState()).toBe(STATES.OPEN);

    clock += 3000;
    expect(breaker.getState()).toBe(STATES.HALF_OPEN);

    await expect(breaker.execute(async () => { throw new Error('still down'); })).rejects.toThrow('still down');
    expect(breaker.getState()).toBe(STATES.OPEN);
  });

  it('limits concurrent probe requests in HALF-OPEN to halfOpenMaxCalls', async () => {
    let clock = 1000;
    const breaker = new CircuitBreaker({
      name: 'test-limit',
      failureThreshold: 1,
      resetTimeoutMs: 1000,
      halfOpenMaxCalls: 1,
      callTimeoutMs: 500,
      now: () => clock,
    });

    await expect(breaker.execute(async () => { throw new Error('down'); })).rejects.toThrow('down');
    clock += 1000;
    expect(breaker.getState()).toBe(STATES.HALF_OPEN);

    let releaseProbe;
    const inFlightProbe = breaker.execute(
      () => new Promise((resolve) => { releaseProbe = () => resolve('done'); })
    );

    // Second concurrent call while 1 probe is in-flight must be rejected
    await expect(breaker.execute(async () => 'extra')).rejects.toBeInstanceOf(CircuitOpenError);

    releaseProbe();
    await expect(inFlightProbe).resolves.toBe('done');
    expect(breaker.getState()).toBe(STATES.CLOSED);
  });

  it('enforces callTimeoutMs and invokes fallbackFn when OPEN or failing', async () => {
    const breaker = new CircuitBreaker({
      name: 'test-timeout',
      failureThreshold: 2,
      resetTimeoutMs: 5000,
      callTimeoutMs: 40,
    });

    const slow = () => new Promise((resolve) => setTimeout(() => resolve('late'), 200));

    const r1 = await breaker.execute(slow, (err) => ({ fallback: true, reason: err.code }));
    expect(r1).toEqual({ fallback: true, reason: 'ETIMEDOUT' });

    const r2 = await breaker.execute(slow, (err) => ({ fallback: true, reason: err.code }));
    expect(r2).toEqual({ fallback: true, reason: 'ETIMEDOUT' });
    expect(breaker.getState()).toBe(STATES.OPEN);

    const r3 = await breaker.execute(async () => 'should-not-run', (err) => ({ fallback: true, reason: err.code }));
    expect(r3).toEqual({ fallback: true, reason: 'ECIRCUITOPEN' });
  });

  it('does not treat SQL constraint errors as PostgreSQL infrastructure failures', () => {
    expect(isPostgresInfraError({ code: '23505', message: 'duplicate key' })).toBe(false);
    expect(isPostgresInfraError({ code: '23503', message: 'foreign key violation' })).toBe(false);
    expect(isPostgresInfraError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' })).toBe(true);
    expect(isPostgresInfraError({ code: '57P01', message: 'terminating connection' })).toBe(true);
    expect(isPostgresInfraError({ message: 'Connection terminated unexpectedly' })).toBe(true);
  });
});
