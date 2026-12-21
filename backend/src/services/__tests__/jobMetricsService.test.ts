import { describe, it, expect, beforeEach } from '@jest/globals';

import { jobMetricsService } from '../jobMetricsService.js';

describe('jobMetricsService', () => {
  beforeEach(() => {
    jobMetricsService.resetAll();
  });

  it('initializes and returns metrics for a job', () => {
    jobMetricsService.initializeJob('sync');

    expect(jobMetricsService.getJobMetrics('sync')).toEqual({
      lastRunAt: null,
      lastSuccessAt: null,
      lastError: null,
      runsTotal: 0,
      failuresTotal: 0,
      durationMs: null,
    });
  });

  it('records successful runs and clears previous errors', () => {
    jobMetricsService.recordFailure('sync', new Error('boom'), 25);
    jobMetricsService.recordSuccess('sync', 40);

    const metrics = jobMetricsService.getJobMetrics('sync');
    expect(metrics).not.toBeNull();
    expect(metrics?.runsTotal).toBe(2);
    expect(metrics?.failuresTotal).toBe(1);
    expect(metrics?.lastError).toBeNull();
    expect(metrics?.durationMs).toBe(40);
    expect(metrics?.lastRunAt).toBeInstanceOf(Date);
    expect(metrics?.lastSuccessAt).toBeInstanceOf(Date);
  });

  it('records failed runs and preserves last success timestamp', () => {
    jobMetricsService.recordSuccess('sync', 10);
    const beforeFailure = jobMetricsService.getJobMetrics('sync')?.lastSuccessAt;

    jobMetricsService.recordFailure('sync', 'timeout', 30);

    const metrics = jobMetricsService.getJobMetrics('sync');
    expect(metrics?.runsTotal).toBe(2);
    expect(metrics?.failuresTotal).toBe(1);
    expect(metrics?.lastError).toBe('timeout');
    expect(metrics?.durationMs).toBe(30);
    expect(metrics?.lastSuccessAt).toEqual(beforeFailure);
    expect(metrics?.lastRunAt).toBeInstanceOf(Date);
  });

  it('tracks jobs independently and supports reset/getAll snapshot', () => {
    jobMetricsService.recordSuccess('a', 5);
    jobMetricsService.recordFailure('b', new Error('bad'), 7);

    const snapshot = jobMetricsService.getAllMetrics();
    expect(Object.keys(snapshot).sort()).toEqual(['a', 'b']);
    expect(snapshot.a.failuresTotal).toBe(0);
    expect(snapshot.b.failuresTotal).toBe(1);

    snapshot.a.runsTotal = 999;
    expect(jobMetricsService.getJobMetrics('a')?.runsTotal).toBe(1);

    jobMetricsService.resetJob('a');
    expect(jobMetricsService.getJobMetrics('a')).toBeNull();
    expect(jobMetricsService.getJobMetrics('b')).not.toBeNull();
  });

  it('handles concurrent-style interleaved updates per job deterministically', () => {
    for (let i = 0; i < 5; i++) {
      jobMetricsService.recordSuccess('sync', i);
      jobMetricsService.recordFailure('sync', `err-${i}`, i + 100);
    }

    const metrics = jobMetricsService.getJobMetrics('sync');
    expect(metrics?.runsTotal).toBe(10);
    expect(metrics?.failuresTotal).toBe(5);
    expect(metrics?.lastError).toBe('err-4');
    expect(metrics?.durationMs).toBe(104);
  });
});
