import { jest, describe, it, expect, beforeEach } from '@jest/globals';

type FakeRedis = {
  on: jest.Mock;
  connect: jest.Mock;
  setEx: jest.Mock;
  get: jest.Mock;
  set: jest.Mock;
  del: jest.Mock;
  keys: jest.Mock;
  scanIterator: jest.Mock;
  ping: jest.Mock;
  quit: jest.Mock;
  eval: jest.Mock;
};

const fakeRedis: FakeRedis = {
  on: jest.fn(),
  connect: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  setEx: jest.fn<() => Promise<string>>().mockResolvedValue('OK'),
  get: jest.fn<() => Promise<string | null>>().mockResolvedValue(null),
  set: jest.fn<() => Promise<string | null>>().mockResolvedValue('OK'),
  del: jest.fn<() => Promise<number>>().mockResolvedValue(1),
  keys: jest.fn<() => Promise<string[]>>().mockResolvedValue([]),
  scanIterator: jest.fn().mockImplementation(async function* () {}),
  ping: jest.fn<() => Promise<string>>().mockResolvedValue('PONG'),
  quit: jest.fn<() => Promise<string>>().mockResolvedValue('OK'),
  eval: jest.fn<() => Promise<number>>().mockResolvedValue(0),
};

jest.unstable_mockModule('redis', () => ({
  createClient: jest.fn(() => fakeRedis),
}));

jest.unstable_mockModule('../../utils/logger.js', () => ({
  default: {
    withContext: () => ({
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    }),
  },
}));

const { cacheService } = await import('../cacheService.js');

describe('cacheService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    fakeRedis.connect.mockResolvedValue(undefined);
    fakeRedis.get.mockResolvedValue(null);
    fakeRedis.setEx.mockResolvedValue('OK');
    fakeRedis.set.mockResolvedValue('OK');
    fakeRedis.del.mockResolvedValue(1);
    fakeRedis.keys.mockResolvedValue([]);
    fakeRedis.ping.mockResolvedValue('PONG');
  });

  it('returns null on cache miss', async () => {
    fakeRedis.get.mockResolvedValueOnce(null);
    await expect(cacheService.get('missing')).resolves.toBeNull();
  });

  it('returns parsed value on cache hit', async () => {
    fakeRedis.get.mockResolvedValueOnce(JSON.stringify({ ok: true }));
    await expect(cacheService.get<{ ok: boolean }>('hit')).resolves.toEqual({ ok: true });
  });

  it('stores values with TTL (expiry)', async () => {
    await cacheService.set('k', { v: 1 }, 42);
    expect(fakeRedis.setEx).toHaveBeenCalledWith('k', 42, JSON.stringify({ v: 1 }));
  });

  it('falls back gracefully when redis get fails', async () => {
    fakeRedis.get.mockRejectedValueOnce(new Error('redis down'));
    await expect(cacheService.get('k')).resolves.toBeNull();
  });

  it('falls back gracefully when redis set fails', async () => {
    fakeRedis.setEx.mockRejectedValueOnce(new Error('redis down'));
    await expect(cacheService.set('k', 'v', 10)).resolves.toBeUndefined();
  });

  it('setNotExists returns false on redis error (fallback)', async () => {
    fakeRedis.set.mockRejectedValueOnce(new Error('redis down'));
    await expect(cacheService.setNotExists('lock', '1', 10)).resolves.toBe(false);
  });

  it('invalidatePattern deletes matching keys', async () => {
    fakeRedis.scanIterator.mockImplementationOnce(async function* () {
      yield ['a', 'b'];
    });
    await cacheService.invalidatePattern('p:*');
    expect(fakeRedis.del).toHaveBeenCalledWith(['a', 'b']);
  });

  it('ping returns error when redis unavailable', async () => {
    fakeRedis.ping.mockRejectedValueOnce(new Error('down'));
    await expect(cacheService.ping()).resolves.toBe('error');
  });
});
