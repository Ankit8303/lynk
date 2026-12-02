const { logger } = require('./logger');

const STATES = {
  CLOSED: 'CLOSED',
  OPEN: 'OPEN',
  HALF_OPEN: 'HALF-OPEN',
};

class CircuitOpenError extends Error {
  constructor(breakerName, retryAfterMs) {
    super(`Circuit breaker '${breakerName}' is OPEN`);
    this.name = 'CircuitOpenError';
    this.code = 'ECIRCUITOPEN';
    this.statusCode = 503;
    this.breakerName = breakerName;
    this.retryAfterMs = Math.max(0, retryAfterMs);
  }
}

class CircuitBreaker {
  constructor({
    name,
    failureThreshold = 5,
    resetTimeoutMs = 15000,
    halfOpenMaxCalls = 2,
    callTimeoutMs = 5000,
    isFailure = () => true,
    now = () => Date.now(),
  }) {
    if (!name) throw new Error('CircuitBreaker requires a name');
    this.name = name;
    this.failureThreshold = failureThreshold;
    this.resetTimeoutMs = resetTimeoutMs;
    this.halfOpenMaxCalls = Math.max(1, halfOpenMaxCalls);
    this.callTimeoutMs = callTimeoutMs;
    this.isFailure = isFailure;
    this.now = now;

    this.state = STATES.CLOSED;
    this.failureCount = 0;
    this.openedAt = null;
    this.halfOpenInFlight = 0;
    this.halfOpenSuccesses = 0;
    this.lastError = null;
    this.lastStateChangeAt = new Date(this.now()).toISOString();
    this.totalSuccesses = 0;
    this.totalFailures = 0;
    this.totalRejected = 0;
  }

  transitionTo(nextState, reason) {
    if (this.state === nextState) return;
    const prevState = this.state;
    this.state = nextState;
    this.lastStateChangeAt = new Date(this.now()).toISOString();

    if (nextState === STATES.OPEN) {
      this.openedAt = this.now();
      this.halfOpenInFlight = 0;
      this.halfOpenSuccesses = 0;
    } else if (nextState === STATES.HALF_OPEN) {
      this.halfOpenInFlight = 0;
      this.halfOpenSuccesses = 0;
    } else if (nextState === STATES.CLOSED) {
      this.failureCount = 0;
      this.openedAt = null;
      this.halfOpenInFlight = 0;
      this.halfOpenSuccesses = 0;
    }

    const level = nextState === STATES.OPEN ? 'error' : 'warn';
    logger[level](`Circuit breaker ${this.name}: ${prevState} -> ${nextState}`, {
      event: 'circuit_breaker.state_change',
      breaker: this.name,
      from: prevState,
      to: nextState,
      reason,
      failureCount: this.failureCount,
    });
  }

  getState() {
    if (this.state === STATES.OPEN && this.openedAt !== null) {
      if (this.now() - this.openedAt >= this.resetTimeoutMs) {
        this.transitionTo(STATES.HALF_OPEN, 'recovery_interval_elapsed');
      }
    }
    return this.state;
  }

  async runWithTimeout(fn) {
    if (!this.callTimeoutMs || this.callTimeoutMs <= 0) {
      return fn();
    }

    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(fn),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`${this.name} operation timed out after ${this.callTimeoutMs}ms`);
            err.code = 'ETIMEDOUT';
            err.isInfraError = true;
            reject(err);
          }, this.callTimeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  onSuccess() {
    this.totalSuccesses++;
    if (this.state === STATES.HALF_OPEN) {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      this.halfOpenSuccesses++;
      if (this.halfOpenSuccesses >= this.halfOpenMaxCalls) {
        this.transitionTo(STATES.CLOSED, 'half_open_probes_succeeded');
      }
    } else if (this.state === STATES.CLOSED) {
      this.failureCount = 0;
    }
  }

  onFailure(err) {
    if (!this.isFailure(err)) {
      if (this.state === STATES.HALF_OPEN) {
        this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      }
      return;
    }

    this.totalFailures++;
    this.lastError = {
      message: err?.message || String(err),
      code: err?.code || null,
      at: new Date(this.now()).toISOString(),
    };

    if (this.state === STATES.HALF_OPEN) {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      this.transitionTo(STATES.OPEN, 'half_open_probe_failed');
      return;
    }

    if (this.state === STATES.CLOSED) {
      this.failureCount++;
      if (this.failureCount >= this.failureThreshold) {
        this.transitionTo(STATES.OPEN, 'failure_threshold_reached');
      }
    }
  }

  async execute(fn, fallbackFn) {
    const currentState = this.getState();

    if (currentState === STATES.OPEN) {
      this.totalRejected++;
      const elapsed = this.now() - (this.openedAt || this.now());
      const retryAfterMs = Math.max(0, this.resetTimeoutMs - elapsed);
      const openErr = new CircuitOpenError(this.name, retryAfterMs);
      if (fallbackFn) return fallbackFn(openErr);
      throw openErr;
    }

    let isHalfOpenAttempt = false;
    if (currentState === STATES.HALF_OPEN) {
      if (this.halfOpenInFlight + this.halfOpenSuccesses >= this.halfOpenMaxCalls) {
        this.totalRejected++;
        const openErr = new CircuitOpenError(this.name, this.resetTimeoutMs);
        if (fallbackFn) return fallbackFn(openErr);
        throw openErr;
      }
      isHalfOpenAttempt = true;
      this.halfOpenInFlight++;
    }

    try {
      const result = await this.runWithTimeout(fn);
      this.onSuccess();
      return result;
    } catch (err) {
      // Ensure in-flight counter is decremented even if isFailure returns false
      if (isHalfOpenAttempt && !this.isFailure(err)) {
        this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      } else {
        this.onFailure(err);
      }

      if (fallbackFn && this.isFailure(err)) {
        return fallbackFn(err);
      }
      throw err;
    }
  }

  getSnapshot() {
    const state = this.getState();
    const nextAttemptAt =
      state === STATES.OPEN && this.openedAt !== null
        ? new Date(this.openedAt + this.resetTimeoutMs).toISOString()
        : null;

    return {
      name: this.name,
      state,
      failureCount: this.failureCount,
      failureThreshold: this.failureThreshold,
      resetTimeoutMs: this.resetTimeoutMs,
      halfOpenMaxCalls: this.halfOpenMaxCalls,
      halfOpenSuccesses: this.halfOpenSuccesses,
      nextAttemptAt,
      lastStateChangeAt: this.lastStateChangeAt,
      lastError: this.lastError,
      metrics: {
        totalSuccesses: this.totalSuccesses,
        totalFailures: this.totalFailures,
        totalRejected: this.totalRejected,
      },
    };
  }

  reset() {
    this.failureCount = 0;
    this.openedAt = null;
    this.halfOpenInFlight = 0;
    this.halfOpenSuccesses = 0;
    this.lastError = null;
    this.state = STATES.CLOSED;
    this.lastStateChangeAt = new Date(this.now()).toISOString();
  }
}

module.exports = {
  STATES,
  CircuitBreaker,
  CircuitOpenError,
};
