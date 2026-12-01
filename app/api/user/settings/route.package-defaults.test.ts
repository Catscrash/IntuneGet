import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Settings go through the database abstraction, so they persist with or
// without Supabase. `stored` is the user's own row; package defaults are a
// deployment-wide setting and are written to the shared row. `lastUpsert` is
// what applies to the user after a save: their row with the shared one on top.
const h = vi.hoisted(() => {
  const state: { stored: unknown; rows: Record<string, Record<string, unknown>>; lastUpsert: unknown } = {
    stored: null,
    rows: {},
    lastUpsert: null,
  };
  const personal = () => (state.stored as Record<string, unknown> | null) ?? {};
  const db = {
    userSettings: {
      get: async (id: string) => (id === 'user-a' ? (state.stored as Record<string, unknown> | null) : state.rows[id] ?? null),
      merge: async (id: string, patch: Record<string, unknown>) => {
        if (id === 'user-a') {
          state.stored = { ...personal(), ...patch };
        } else {
          state.rows[id] = { ...(state.rows[id] ?? {}), ...patch };
        }
        state.lastUpsert = { ...personal(), ...(state.rows.__server__ ?? {}) };
        return id === 'user-a' ? state.stored : state.rows[id];
      },
    },
  };
  return { state, db };
});

vi.mock('@/lib/db', () => ({
  getDatabase: () => h.db,
}));
vi.mock('@/lib/auth-utils', () => ({
  parseAccessToken: async (header: string | null) => (header ? { userId: 'user-a' } : null),
}));

import { GET, PATCH } from './route';

function patch(body: unknown) {
  return PATCH(new NextRequest('http://localhost/api/user/settings', {
    method: 'PATCH',
    headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));
}
function get() {
  return GET(new NextRequest('http://localhost/api/user/settings', { headers: { Authorization: 'Bearer t' } }));
}

const forbidden = {
  installCommand: 'evil.exe', uninstallCommand: 'x', detectionRules: [{ type: 'file' }],
  processesToClose: [{ name: 'x' }], registryMarkerPath: 'HKLM\\x', reviewedExactUninstall: true,
  brandingLogoPath: 'C:\\x.png', postInstallCommands: ['x'], verifyInstall: false,
  brandingCompanyName: 'Acme', customPrompts: [], deferDeadline: '2026-01-01', requiredDiskSpace: 5,
  forceCloseProcessesCountdown: 30,
};

beforeEach(() => {
  h.state.stored = null;
  h.state.rows = {};
  h.state.lastUpsert = null;
});

describe('package defaults in user settings', () => {
  it.each(['x', 1, true])('rejects scalar defaults %s even alongside a valid setting', async (value) => {
    for (const body of [{ packageDefaults: value }, { theme: 'dark', packageDefaults: value }]) {
      expect((await patch(body)).status).toBe(400);
      expect(h.state.lastUpsert).toBeNull();
    }
  });

  it('allows other settings when defaults are omitted', async () => {
    expect((await patch({ theme: 'dark' })).status).toBe(200);
    expect(h.state.lastUpsert).toMatchObject({ theme: 'dark' });
  });

  it('replaces defaults so an omitted optional deferral limit is removed', async () => {
    h.state.stored = { packageDefaults: { allowDefer: true, deferDays: 7 }, theme: 'dark' };
    expect((await patch({ packageDefaults: { allowDefer: true } })).status).toBe(200);
    expect(h.state.lastUpsert).toEqual({ packageDefaults: { allowDefer: true }, theme: 'dark' });
  });
  it('returns null defaults when nothing is stored', async () => {
    const body = await (await get()).json();
    expect(body.settings.packageDefaults).toBeNull();
  });

  it('keeps only allowlisted values and drops commands, detection, paths and verifyInstall', async () => {
    const response = await patch({
      packageDefaults: {
        ...forbidden,
        deployMode: 'NonInteractive', allowDefer: true, deferTimes: 5, closeCountdown: 120,
        restartPrompt: { enabled: true, countdownSeconds: 600, countdownNoHideSeconds: 60 },
      },
    });
    expect(response.status).toBe(200);
    const stored = (h.state.lastUpsert as { packageDefaults: unknown }).packageDefaults;
    expect(stored).toEqual({
      deployMode: 'NonInteractive', allowDefer: true, deferTimes: 5, closeCountdown: 120,
      restartPrompt: { enabled: true, countdownSeconds: 600, countdownNoHideSeconds: 60 },
    });
    expect((await response.json()).settings.packageDefaults).toEqual(stored);
  });

  it('drops out of range, fractional and unknown enum values', async () => {
    await patch({ packageDefaults: { deployMode: 'Loud', deferTimes: 0, deferDays: 1.5, closeCountdown: 9999, allowDefer: 'yes', restartPrompt: { enabled: true, countdownSeconds: 5, countdownNoHideSeconds: 60 }, checkDiskSpace: true } });
    expect((h.state.lastUpsert as { packageDefaults: unknown }).packageDefaults).toEqual({ checkDiskSpace: true });
  });

  it('rejects array payloads and array defaults', async () => {
    expect((await patch([{ packageDefaults: { allowDefer: true } }])).status).toBe(400);
    expect((await patch({ packageDefaults: [{ allowDefer: true }] })).status).toBe(400);
    expect(h.state.lastUpsert).toBeNull();
  });

  it('clears stored defaults with an explicit null', async () => {
    h.state.stored = { packageDefaults: { allowDefer: true }, theme: 'dark' };
    const response = await patch({ packageDefaults: null });
    expect(response.status).toBe(200);
    expect(h.state.lastUpsert).toEqual({ packageDefaults: null, theme: 'dark' });
  });

  it('preserves saved defaults when an object contains no valid values', async () => {
    h.state.stored = { packageDefaults: { deployMode: 'Auto' }, theme: 'dark' };
    const before = structuredClone(h.state.stored);
    expect((await patch({ packageDefaults: { deferTimes: 0, installCommand: 'bad' } })).status).toBe(400);
    expect((await patch({ packageDefaults: {} })).status).toBe(400);
    expect(h.state.lastUpsert).toBeNull();
    expect(h.state.stored).toEqual(before);
  });

  it('cleans garbage stored defaults on read', async () => {
    h.state.stored = { packageDefaults: { installCommand: 'evil.exe', verifyInstall: false, deployMode: 'Auto' } };
    const body = await (await get()).json();
    expect(body.settings.packageDefaults).toEqual({ deployMode: 'Auto' });
  });

  it('stores defaults in the shared row, so every admin starts from the same settings', async () => {
    expect((await patch({ packageDefaults: { deployMode: 'Interactive', allowDefer: true } })).status).toBe(200);
    expect(h.state.rows.__server__).toEqual({ packageDefaults: { deployMode: 'Interactive', allowDefer: true } });
    expect(h.state.stored).toBeNull();
  });

  it('falls back to a defaults object saved before the setting became shared', async () => {
    h.state.stored = { packageDefaults: { deployMode: 'Auto' } };
    expect((await (await get()).json()).settings.packageDefaults).toEqual({ deployMode: 'Auto' });
    h.state.rows.__server__ = { packageDefaults: null };
    expect((await (await get()).json()).settings.packageDefaults).toBeNull();
  });
});
