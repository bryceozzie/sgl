import { describe, expect, it } from 'vitest';

/**
 * Fix round 2: the `browser` project provides `virtual:sgl-help-content`
 * (root `vitest.config.ts`, the real `helpContentPlugin()`), so the lazy
 * `help-content` chunk loads the real compiled help here rather than failing
 * to resolve and leaving the dependency scan to abort.
 */
describe('the help content in the browser project', () => {
  it('loads the real compiled help, quick start included', async () => {
    const { default: content } = await import('../src/help/help-content.js');
    expect(content.entries.length).toBeGreaterThan(10);
    expect(content.entries.some((e) => e.id === 'topic/quickstart')).toBe(true);
  });
});
