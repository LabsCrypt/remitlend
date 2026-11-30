import { parseCappedLimit } from '../queryHelpers.js';
import type { Request } from 'express';

describe('parseCappedLimit', () => {
  const mockRequest = (query: Record<string, unknown> = {}): Partial<Request> => ({
    query,
  });

  describe('empty filters and missing values', () => {
    it('returns default limit when query object is completely empty', () => {
      const req = mockRequest({}) as Request;
      expect(parseCappedLimit(req)).toBe(20);
    });

    it('returns default limit when limit parameter is undefined', () => {
      const req = mockRequest({ limit: undefined }) as Request;
      expect(parseCappedLimit(req, 20)).toBe(20);
    });

    it('returns default limit when limit parameter is an empty string', () => {
      const req = mockRequest({ limit: '' }) as Request;
      expect(parseCappedLimit(req, 20)).toBe(20);
    });

    it('returns default limit when limit parameter contains only whitespace', () => {
      const req = mockRequest({ limit: '   ' }) as Request;
      expect(parseCappedLimit(req, 20)).toBe(20);
    });
  });

  describe('null and non-primitive query values', () => {
    it('returns default limit when limit is explicitly null', () => {
      const req = mockRequest({ limit: null }) as Request;
      expect(parseCappedLimit(req, 20)).toBe(20);
    });

    it('returns default limit when limit is boolean string true or false', () => {
      expect(parseCappedLimit(mockRequest({ limit: 'true' }) as Request, 20)).toBe(20);
      expect(parseCappedLimit(mockRequest({ limit: 'false' }) as Request, 20)).toBe(20);
    });

    it('returns default limit when limit is NaN', () => {
      const req = mockRequest({ limit: NaN }) as Request;
      expect(parseCappedLimit(req, 20)).toBe(20);
    });
  });

  describe('conflicting operators and query structure injection', () => {
    it('returns default limit when limit is an array of conflicting values', () => {
      const req = mockRequest({ limit: ['10', '50'] }) as Request;
      expect(parseCappedLimit(req, 20)).toBe(20);
    });

    it('returns default limit when limit is an object with nested operator keys', () => {
      const req = mockRequest({ limit: { gte: '10' } }) as Request;
      expect(parseCappedLimit(req, 20)).toBe(20);
    });

    it('returns default limit when limit contains MongoDB/SQL style operator strings', () => {
      expect(parseCappedLimit(mockRequest({ limit: '$gt:10' }) as Request, 20)).toBe(20);
      expect(parseCappedLimit(mockRequest({ limit: '>=25' }) as Request, 20)).toBe(20);
    });
  });

  describe('valid limits and MAX_LIMIT capping', () => {
    it('returns provided limit when equal to minimum valid limit (1)', () => {
      const req = mockRequest({ limit: '1' }) as Request;
      expect(parseCappedLimit(req, 20)).toBe(1);
    });

    it('returns provided limit when well within MAX_LIMIT', () => {
      const req = mockRequest({ limit: '50' }) as Request;
      expect(parseCappedLimit(req, 20)).toBe(50);
    });

    it('returns exactly MAX_LIMIT when limit equals 100', () => {
      const req = mockRequest({ limit: '100' }) as Request;
      expect(parseCappedLimit(req, 20)).toBe(100);
    });

    it('caps at MAX_LIMIT when provided limit is just above MAX_LIMIT (101)', () => {
      const req = mockRequest({ limit: '101' }) as Request;
      expect(parseCappedLimit(req, 20)).toBe(100);
    });

    it('caps at MAX_LIMIT when provided limit vastly exceeds MAX_LIMIT', () => {
      const req = mockRequest({ limit: '1000000' }) as Request;
      expect(parseCappedLimit(req, 20)).toBe(100);
    });
  });

  describe('invalid numeric boundaries and non-integer values', () => {
    it('returns default limit when provided limit is 0', () => {
      const req = mockRequest({ limit: '0' }) as Request;
      expect(parseCappedLimit(req, 20)).toBe(20);
    });

    it('returns default limit when provided limit is negative', () => {
      const req = mockRequest({ limit: '-10' }) as Request;
      expect(parseCappedLimit(req, 20)).toBe(20);
    });

    it('returns default limit when provided limit is a decimal number', () => {
      const req = mockRequest({ limit: '50.5' }) as Request;
      expect(parseCappedLimit(req, 20)).toBe(20);
    });

    it('returns default limit when limit is Infinity or -Infinity', () => {
      expect(parseCappedLimit(mockRequest({ limit: 'Infinity' }) as Request, 20)).toBe(20);
      expect(parseCappedLimit(mockRequest({ limit: '-Infinity' }) as Request, 20)).toBe(20);
    });

    it('returns default limit when limit is an arbitrary invalid string', () => {
      const req = mockRequest({ limit: 'invalid_param' }) as Request;
      expect(parseCappedLimit(req, 20)).toBe(20);
    });
  });

  describe('custom defaultLimit configuration', () => {
    it('falls back to custom default limit when provided limit is invalid', () => {
      const req = mockRequest({ limit: 'bad_number' }) as Request;
      expect(parseCappedLimit(req, 35)).toBe(35);
    });

    it('falls back to default 20 when defaultLimit argument is omitted', () => {
      const req = mockRequest({ limit: undefined }) as Request;
      expect(parseCappedLimit(req)).toBe(20);
    });
  });
});

describe('parseCappedLimit with empty, null, and conflicting filters', () => {
  const mockQuery = (query: Record<string, unknown>): Request => ({ query }) as unknown as Request;

  it('uses the default when the query object has no filter keys', () => {
    expect(parseCappedLimit(mockQuery({}), 20)).toBe(20);
  });

  it('uses the default when the limit filter is empty, null, or undefined', () => {
    expect(parseCappedLimit(mockQuery({ limit: '' }), 20)).toBe(20);
    expect(parseCappedLimit(mockQuery({ limit: null }), 20)).toBe(20);
    expect(parseCappedLimit(mockQuery({ limit: undefined }), 20)).toBe(20);
  });

  it('uses the default when repeated limit filters conflict', () => {
    expect(parseCappedLimit(mockQuery({ limit: ['5', '50'] }), 20)).toBe(20);
  });

  it('uses the default when conflicting limits appear alongside unrelated filters', () => {
    expect(parseCappedLimit(mockQuery({ status: 'open', limit: ['5', '50'] }), 20)).toBe(20);
  });

  it('coerces a single repeated limit filter to its numeric value', () => {
    expect(parseCappedLimit(mockQuery({ limit: ['35'] }), 20)).toBe(35);
  });

  it('ignores unrelated filters when a valid limit is provided', () => {
    expect(parseCappedLimit(mockQuery({ status: 'open', cursor: 'abc', limit: '25' }), 20)).toBe(
      25,
    );
  });
});

describe('parseCappedLimit boundaries and error contract', () => {
  const mockQuery = (limit: unknown): Request => ({ query: { limit } }) as unknown as Request;

  it.each([
    ['minimum positive integer', '1', 1],
    ['whitespace-padded value', ' 42 ', 42],
    ['explicit plus sign', '+25', 25],
    ['one below the cap', '99', 99],
    ['scientific notation at the cap', '1e2', 100],
    ['one above the cap', '101', 100],
  ] as Array<[string, unknown, number]>)('accepts %s', (_label, limit, expected) => {
    expect(parseCappedLimit(mockQuery(limit), 20)).toBe(expected);
  });

  it.each([
    ['empty string', ''],
    ['null', null],
    ['undefined', undefined],
    ['zero', '0'],
    ['negative zero', '-0'],
    ['negative number', '-10'],
    ['decimal', '50.5'],
    ['positive infinity', 'Infinity'],
    ['negative infinity', '-Infinity'],
    ['NaN', 'NaN'],
    ['non-numeric text', 'invalid'],
    ['conflicting repeated filters', ['5', '50']],
    ['empty repeated filters', []],
    ['object value', {}],
  ] as Array<[string, unknown]>)('falls back to the default for %s', (_label, limit) => {
    expect(parseCappedLimit(mockQuery(limit), 20)).toBe(20);
  });

  it('honors a caller-supplied default for missing and invalid filters', () => {
    expect(parseCappedLimit({ query: {} } as unknown as Request, 7)).toBe(7);
    expect(parseCappedLimit(mockQuery(null), 7)).toBe(7);
  });

  it('caps explicit limits independently of a smaller caller-supplied default', () => {
    expect(parseCappedLimit(mockQuery('250'), 7)).toBe(100);
  });

  it('does not cap a caller-supplied default larger than MAX_LIMIT', () => {
    expect(parseCappedLimit({ query: {} } as unknown as Request, 250)).toBe(250);
  });
});
