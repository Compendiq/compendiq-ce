import { describe, expect, it } from 'vitest';
import {
  BulkUserImportApplyResponseSchema,
  BulkUserImportHandoverResponseSchema,
  BulkUserImportPreviewResponseSchema,
} from './bulk-user-ops.js';

const legacy = { created: 2, updated: 1, skipped: 0, errors: [{ row: 4, message: 'Invalid email address' }] };
const entry = { row: 3, username: 'new.user', temporaryPassword: '0123456789abcdef0123' };

describe('bulk user import apply responses (ee#313)', () => {
  it('legacy result parses with the legacy schema', () => {
    expect(BulkUserImportApplyResponseSchema.parse(legacy)).toEqual(legacy);
  });

  it('legacy result rejects a malformed body', () => {
    expect(BulkUserImportApplyResponseSchema.safeParse({ created: 1, updated: 0, skipped: 0 }).success).toBe(false);
    expect(BulkUserImportApplyResponseSchema.safeParse({ ...legacy, created: '2' }).success).toBe(false);
    expect(BulkUserImportApplyResponseSchema.safeParse({ ...legacy, errors: [{ row: 0, message: 'x' }] }).success).toBe(false);
    expect(BulkUserImportApplyResponseSchema.safeParse(null).success).toBe(false);
  });

  it('hand-over result parses with passwords and with an empty list', () => {
    const withPasswords = { ...legacy, handoverVersion: 1, temporaryPasswords: [entry] };
    expect(BulkUserImportHandoverResponseSchema.parse(withPasswords)).toEqual(withPasswords);
    const confirmed = { ...legacy, handoverVersion: 1, temporaryPasswords: [] };
    expect(BulkUserImportHandoverResponseSchema.parse(confirmed)).toEqual(confirmed);
  });

  it('a 200 without temporaryPasswords fails the hand-over schema', () => {
    expect(BulkUserImportHandoverResponseSchema.safeParse({ ...legacy, handoverVersion: 1 }).success).toBe(false);
  });

  it('a valid legacy body fails the hand-over schema', () => {
    expect(BulkUserImportHandoverResponseSchema.safeParse(legacy).success).toBe(false);
  });

  it('hand-over version and entries are exact', () => {
    expect(BulkUserImportHandoverResponseSchema.safeParse({ ...legacy, handoverVersion: 2, temporaryPasswords: [] }).success).toBe(false);
    for (const bad of [
      { ...entry, temporaryPassword: '' },
      { ...entry, username: '' },
      { ...entry, row: 1.5 },
      { row: entry.row, username: entry.username },
    ]) {
      expect(
        BulkUserImportHandoverResponseSchema.safeParse({ ...legacy, handoverVersion: 1, temporaryPasswords: [bad] }).success,
      ).toBe(false);
    }
  });
});

describe('bulk user import preview invitationHandover (ee#313)', () => {
  const preview = {
    rows: [],
    summary: { total: 0, valid: 0, invalid: 0, wouldCreate: 0, wouldUpdate: 0, wouldSkip: 0 },
  };

  it('is optional (older servers omit it)', () => {
    expect(BulkUserImportPreviewResponseSchema.parse(preview)).toEqual(preview);
  });

  it('parses when present and rejects another version', () => {
    const invitationHandover = { version: 1, maxInvitationsPerImport: 50, wouldInvite: 51 };
    expect(BulkUserImportPreviewResponseSchema.parse({ ...preview, invitationHandover }).invitationHandover)
      .toEqual(invitationHandover);
    expect(
      BulkUserImportPreviewResponseSchema.safeParse({ ...preview, invitationHandover: { ...invitationHandover, version: 2 } }).success,
    ).toBe(false);
  });
});
