import { describe, it, expect } from 'vitest';
import { parseMaintainerIds, isMaintainerSession } from '../src/utils/maintainerGate.js';

describe('maintainer gate', () => {
    it('parses a comma-separated allowlist and drops blanks', () => {
        expect(parseMaintainerIds(' ItsMitch , , gtaw:43132 ')).toEqual(['itsmitch', 'gtaw:43132']);
        expect(parseMaintainerIds('')).toEqual([]);
        expect(parseMaintainerIds(undefined)).toEqual([]);
    });

    it('fails closed when the env allowlist is missing or empty', () => {
        expect(isMaintainerSession({ envValue: '', claims: { gtawUsername: 'ItsMitch' }, firebaseUser: { uid: 'gtaw:43132' } })).toBe(false);
        expect(isMaintainerSession({ envValue: undefined, oauthUser: { username: 'ItsMitch' } })).toBe(false);
    });

    it('matches UCP username, Firebase uid and email case-insensitively', () => {
        const envValue = 'ItsMitch, gtaw:43132, Admin@Example.com';
        expect(isMaintainerSession({ envValue, claims: { gtawUsername: 'itsmitch' } })).toBe(true);
        expect(isMaintainerSession({ envValue, oauthUser: { username: 'ITSMITCH' } })).toBe(true);
        expect(isMaintainerSession({ envValue, firebaseUser: { uid: 'gtaw:43132' } })).toBe(true);
        expect(isMaintainerSession({ envValue, firebaseUser: { email: 'admin@example.com' } })).toBe(true);
    });

    it('rejects everyone else and empty sessions', () => {
        const envValue = 'ItsMitch,gtaw:43132';
        expect(isMaintainerSession({ envValue, claims: { gtawUsername: 'someoneelse' }, firebaseUser: { uid: 'gtaw:999' } })).toBe(false);
        expect(isMaintainerSession({ envValue })).toBe(false);
        expect(isMaintainerSession({ envValue, claims: {} })).toBe(false);
    });
});
