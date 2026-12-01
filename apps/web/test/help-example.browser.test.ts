import { h, render as mount } from 'preact';
import { afterEach, describe, expect, it } from 'vitest';
import { Example } from '../src/help/help.js';
import type { ExampleSpec } from '../src/help/content.js';
import type { HelpDeps } from '../src/toolbar/HelpButton.js';

/**
 * Fix round 1, item 4: "Open as new document" is one open at a time. A
 * second press while the first is pending made a second document.
 */

afterEach(() => {
  mount(null, document.body);
  document.body.replaceChildren();
});

const spec = { id: 'x#1', mode: 'example', expect: [], preview: false, source: 'a\n', tokens: [] } as unknown as ExampleSpec;

function setup(openExample: HelpDeps['openExample']): { readonly button: HTMLButtonElement; readonly toasts: string[] } {
  const toasts: string[] = [];
  const deps = { openExample, toasts: { push: (m: string) => void toasts.push(m) } } as unknown as HelpDeps;
  mount(h(Example, { spec, deps }), document.body);
  return { button: document.querySelector<HTMLButtonElement>('.help-open')!, toasts };
}

describe('Open as new document (fix round 1, item 4)', () => {
  it('a double click opens one document; the button is marked aria-disabled while it is pending (focus stays), then back', async () => {
    let calls = 0;
    let finish: (opened: boolean) => void = () => undefined;
    const { button, toasts } = setup(() => {
      calls += 1;
      return new Promise<boolean>((r) => (finish = r));
    });
    button.click();
    button.click();
    expect(calls).toBe(1);
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(button.getAttribute('aria-disabled')).toBe('true');
    finish(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(button.hasAttribute('aria-disabled')).toBe(false);
    expect(toasts).toHaveLength(1);
    button.click();
    expect(calls).toBe(2);
  });

  it('a rejected open is reported, and the button comes back', async () => {
    const { button, toasts } = setup(() => Promise.reject(new Error('no')));
    button.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(toasts).toEqual(["Couldn't open the example as a new document."]);
    expect(button.hasAttribute('aria-disabled')).toBe(false);
  });
});
