import { jest } from '@jest/globals';
import jwt from 'jsonwebtoken';
import request from 'supertest';

process.env.JWT_SECRET = 'user-profile-authz-test-secret';
process.env.PII_KEK_KEY = '0'.repeat(64);
process.env.PII_KEK_ID = 'test-kek';

type Row = Record<string, unknown> & { metadata: Record<string, unknown> };

const queryMock = jest.fn<(sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>>();
const cacheGetMock = jest.fn<(key: string) => Promise<boolean | null>>();

jest.unstable_mockModule('../db/connection.js', () => ({
  withAdvisoryLock: async (_key: string, fn: () => Promise<unknown>) => fn(),
  default: { query: queryMock },
  query: queryMock,
  pool: { query: queryMock },
  getClient: jest.fn(),
  withTransaction: jest.fn(),
}));

jest.unstable_mockModule('../services/cacheService.js', () => ({
  cacheService: {
    ping: jest.fn<() => Promise<string>>().mockResolvedValue('ok'),
    get: cacheGetMock,
  },
}));

jest.unstable_mockModule('../services/sorobanService.js', () => ({
  sorobanService: {
    ping: jest.fn<() => Promise<string>>().mockResolvedValue('ok'),
    getScoreConfig: jest.fn(() => ({ repaymentDelta: 20, defaultPenalty: 50 })),
  },
}));

const { default: app } = await import('../app.js');

const alice = `G${'A'.repeat(55)}`;
const bob = `G${'B'.repeat(55)}`;

function sign(publicKey: string, claims: object = {}, secret = process.env.JWT_SECRET!) {
  return jwt.sign(
    { publicKey, role: 'borrower', scopes: ['read:profile', 'write:profile'], ...claims },
    secret,
    { algorithm: 'HS256' },
  );
}

const auth = (publicKey = alice) => ({ Authorization: `Bearer ${sign(publicKey)}` });

function profileRow(publicKey: string, overrides: Record<string, unknown> = {}): Row {
  return {
    id: 1,
    public_key: publicKey,
    display_name: null,
    email: null,
    phone: null,
    email_enabled: false,
    sms_enabled: false,
    metadata: {},
    created_at: '2026-05-27T00:00:00.000Z',
    updated_at: '2026-05-27T00:00:00.000Z',
    ...overrides,
  };
}

/** Every SELECT and UPDATE answers with the row owned by the key in the query parameters. */
function useProfiles(...rows: Row[]) {
  queryMock.mockImplementation(async (_sql, params) => ({
    rows: rows.filter((row) => row.public_key === params.at(-1)),
  }));
}

const updateCalls = () =>
  queryMock.mock.calls.filter(([sql]) => sql.includes('UPDATE user_profiles'));

const errorBody = (code: string, message: string) => ({
  success: false,
  message,
  error: { code, message },
});

beforeEach(() => {
  queryMock.mockReset();
  cacheGetMock.mockReset().mockResolvedValue(null);
});

describe.each(['/user/profile', '/api/user/profile', '/api/v1/user/profile'])(
  'authentication on %s',
  (path) => {
    const now = Math.floor(Date.now() / 1000);

    it.each([
      ['no token', {}, 'Missing or invalid Authorization header'],
      [
        'a non-bearer header',
        { Authorization: 'Basic abc' },
        'Missing or invalid Authorization header',
      ],
      [
        'a token signed with another secret',
        { Authorization: `Bearer ${sign(alice, {}, 'attacker-secret')}` },
        'Invalid or expired token',
      ],
      [
        'an expired token',
        { Authorization: `Bearer ${sign(alice, { exp: now - 60 })}` },
        'Invalid or expired token',
      ],
    ])('rejects GET and PATCH with %s', async (_name, headers: Record<string, string>, message) => {
      for (const response of [
        await request(app).get(path).set(headers),
        await request(app).patch(path).set(headers).send({ displayName: 'x' }),
      ]) {
        expect(response.status).toBe(401);
        expect(response.body).toEqual(errorBody('UNAUTHORIZED', message));
      }
      expect(queryMock).not.toHaveBeenCalled();
    });
  },
);

describe('token handling', () => {
  it('rejects a token passed in the query string', async () => {
    const response = await request(app).get(`/user/profile?token=${sign(alice)}`);

    expect(response.status).toBe(401);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it.each([
    ['the token is revoked', () => cacheGetMock.mockResolvedValue(true)],
    ['the revocation store fails', () => cacheGetMock.mockRejectedValue(new Error('redis down'))],
  ])('rejects the request when %s', async (_name, arrange) => {
    arrange();

    const response = await request(app)
      .get('/user/profile')
      .set('Authorization', `Bearer ${sign(alice, { jti: 'session-1' })}`);

    expect(response.status).toBe(401);
    expect(response.body).toEqual(errorBody('UNAUTHORIZED', 'Token has been revoked'));
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('accepts the session cookie', async () => {
    useProfiles(profileRow(alice));

    const response = await request(app)
      .get('/user/profile')
      .set('Cookie', `remitlend_jwt=${sign(alice)}`);

    expect(response.status).toBe(200);
    expect(response.body.walletAddress).toBe(alice);
  });
});

describe('cross-user access', () => {
  const rows = () => [
    profileRow(alice, { display_name: 'Alice' }),
    profileRow(bob, { id: 2, display_name: 'Bob', email: 'bob@example.com' }),
  ];

  it('reads only the profile of the token owner, whatever the caller asks for', async () => {
    useProfiles(...rows());

    const response = await request(app)
      .get(`/user/profile?publicKey=${bob}&walletAddress=${bob}`)
      .set(auth(alice));

    expect(response.body).toMatchObject({ walletAddress: alice, displayName: 'Alice', email: '' });
    expect(queryMock.mock.calls.map(([, params]) => params)).toEqual([[alice]]);
  });

  it('writes only to the profile of the token owner', async () => {
    useProfiles(...rows());

    await request(app).patch('/user/profile').set(auth(alice)).send({ displayName: 'Mallory' });

    expect(updateCalls().map(([, params]) => params)).toEqual([['Mallory', alice]]);
  });

  it('has no route that addresses another profile', async () => {
    const response = await request(app).get(`/user/profile/${bob}`).set(auth(alice));

    expect(response.status).toBe(404);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it.each([
    ['publicKey', bob],
    ['public_key', bob],
    ['walletAddress', bob],
    ['id', '2'],
    ['kycVerified', true],
    ['metadata', { kycVerified: true }],
  ])('rejects the non-editable field %s', async (field, value) => {
    const response = await request(app)
      .patch('/user/profile')
      .set(auth(alice))
      .send({ [field]: value });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(queryMock).not.toHaveBeenCalled();
  });
});

describe('missing profiles and database failures', () => {
  it('retries when a concurrent request wins the first insert', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [profileRow(alice)] });

    const response = await request(app).get('/user/profile').set(auth());

    expect(response.status).toBe(200);
    expect(response.body.walletAddress).toBe(alice);
    expect(queryMock).toHaveBeenCalledTimes(2);
  });

  it('returns a generic 500 when the profile cannot be loaded or created', async () => {
    queryMock.mockResolvedValue({ rows: [] });

    const response = await request(app).get('/user/profile').set(auth());

    expect(response.status).toBe(500);
    expect(response.body).toEqual(errorBody('INTERNAL_ERROR', 'Internal server error'));
    expect(queryMock).toHaveBeenCalledTimes(2);
  });

  it('returns 404 when the profile disappears before the update', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [profileRow(alice)] })
      .mockResolvedValueOnce({ rows: [] });

    const response = await request(app)
      .patch('/user/profile')
      .set(auth())
      .send({ displayName: 'x' });

    expect(response.status).toBe(404);
    expect(response.body).toEqual(errorBody('NOT_FOUND', 'User profile not found'));
  });

  it('does not leak database error text', async () => {
    queryMock.mockRejectedValue(new Error('relation "user_profiles" does not exist'));

    const response = await request(app).get('/user/profile').set(auth());

    expect(response.status).toBe(500);
    expect(response.body).toEqual(errorBody('INTERNAL_ERROR', 'Internal server error'));
  });
});

describe('field boundaries', () => {
  const longEmail = (length: number) =>
    `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(length - 197)}.com`;
  const longUrl = (length: number) => `https://example.com/${'a'.repeat(length - 20)}`;

  it.each([
    ['displayName', 'a'.repeat(255)],
    ['phone', '1'.repeat(50)],
    ['email', longEmail(255)],
    ['avatarUrl', longUrl(2048)],
    ['locale', 'en'],
    ['locale', 'en-US'],
  ])('accepts %s at its limit: %s', async (field, value) => {
    useProfiles(profileRow(alice));

    const response = await request(app)
      .patch('/user/profile')
      .set(auth())
      .send({ [field]: value });

    expect(response.status).toBe(200);
    expect(updateCalls()).toHaveLength(1);
  });

  it.each([
    ['displayName', 'a'.repeat(256)],
    ['phone', '1'.repeat(51)],
    ['email', longEmail(256)],
    ['avatarUrl', longUrl(2049)],
    ['avatarUrl', 'not-a-url'],
    ['locale', 'EN'],
    ['locale', 'en_US'],
    ['locale', 'eng'],
    ['displayName', 42],
  ])('rejects an invalid %s: %s', async (field, value) => {
    const response = await request(app)
      .patch('/user/profile')
      .set(auth())
      .send({ [field]: value });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      success: false,
      message: 'Validation failed',
      error: { code: 'VALIDATION_ERROR', field },
    });
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('does not write on an empty patch', async () => {
    useProfiles(profileRow(alice, { display_name: 'Alice' }));

    const response = await request(app).patch('/user/profile').set(auth()).send({});

    expect(response.status).toBe(200);
    expect(response.body.displayName).toBe('Alice');
    expect(updateCalls()).toHaveLength(0);
  });

  it('removes cleared metadata keys, including the legacy avatar_url', async () => {
    useProfiles(profileRow(alice));

    await request(app).patch('/user/profile').set(auth()).send({ locale: null, avatarUrl: null });

    expect(updateCalls()[0][1]).toEqual([['locale', 'avatar_url', 'avatarUrl'], '{}', alice]);
  });
});

describe('concurrent updates', () => {
  /**
   * Holds both initial reads until the two requests have made them, so both see the same stale row.
   * Metadata writes then apply the statement's "remove keys, then merge" parameters to stored state.
   */
  function useRacingStore(stored: Row) {
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;

    queryMock.mockImplementation(async (sql, params) => {
      if (!sql.includes('UPDATE user_profiles')) {
        const snapshot = structuredClone(stored);
        if (++reads === 2) release();
        await bothRead;
        return { rows: [snapshot] };
      }

      expect(sql).toContain(
        "metadata = (COALESCE(metadata, '{}'::jsonb) - $1::text[]) || $2::jsonb",
      );
      const [removed, patch] = params as [string[], string];
      for (const key of removed) delete stored.metadata[key];
      Object.assign(stored.metadata, JSON.parse(patch));
      return { rows: [structuredClone(stored)] };
    });
  }

  it('keeps both changes when two requests edit different metadata fields', async () => {
    const stored = profileRow(alice, {
      metadata: { kycVerified: true, avatar_url: 'https://example.com/old.png' },
    });
    useRacingStore(stored);

    const responses = await Promise.all([
      request(app).patch('/user/profile').set(auth()).send({ locale: 'fr-FR' }),
      request(app)
        .patch('/user/profile')
        .set(auth())
        .send({ avatarUrl: 'https://example.com/new.png' }),
    ]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(stored.metadata).toEqual({
      kycVerified: true,
      locale: 'fr-FR',
      avatarUrl: 'https://example.com/new.png',
    });
  });
});
