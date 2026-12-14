import { describe, expect, it } from 'vitest';
import {
  buildAiBom,
  MODELS,
  OUTSIDE_MODELS_TS,
  PRICES_USD_PER_MTOK,
  renderAiBom,
  REVIEW_MODELS,
  uses,
} from '../../../scripts/ai-bom.js';

describe('AI bill of materials (#145, AISVS 6.2.1 / 6.2.3)', () => {
  const bom = buildAiBom();

  it('docs/security/ai-bom.json is what scripts/ai-bom.ts builds now (run `pnpm ai-bom`)', async () => {
    await expect(renderAiBom(bom)).toMatchFileSnapshot('../../../docs/security/ai-bom.json');
  });

  it('every entry names its vendor, provider, transport, definition and users', () => {
    expect(bom.models.length).toBeGreaterThan(0);
    for (const m of bom.models) {
      for (const field of [m.id, m.vendor, m.provider, m.transport]) expect(field).not.toBe('');
      expect(m.definedIn.length).toBeGreaterThan(0);
      expect(m.usedBy.length).toBeGreaterThan(0);
      for (const u of m.usedBy) {
        expect(u.agent).not.toBe('');
        expect(u.role).not.toBe('');
      }
      if (m.hosts) expect(m.hosts.length).toBeGreaterThan(0);
    }
  });

  it('every price row belongs to a model an agent uses', () => {
    const ids = new Set(bom.models.map((m) => m.id));
    expect(Object.keys(PRICES_USD_PER_MTOK).filter((id) => !ids.has(id))).toEqual([]);
  });
});

describe('model registry (#145, AISVS 3.1.1)', () => {
  const registered = new Set<string>([
    ...Object.values(MODELS),
    ...Object.values(REVIEW_MODELS).map((m) => m.id),
  ]);

  it('every model id an agent uses is in models.ts, except the pinned known gaps', () => {
    const outside = [...new Set(uses().map((u) => u.id))].filter((id) => !registered.has(id));
    expect(outside.sort()).toEqual(Object.keys(OUTSIDE_MODELS_TS).sort());
  });

  it('every model in models.ts is used by an agent (no stale registry entry)', () => {
    const used = new Set(uses().map((u) => u.id));
    expect([...registered].filter((id) => !used.has(id))).toEqual([]);
  });
});
