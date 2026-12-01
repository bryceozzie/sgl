import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { createEditorState } from '../src/editor/extensions.js';

/**
 * F41 (execution plan §2.1): typing fast at the end of the example sometimes
 * put a character after the ones typed next (`ayments.api -> dbp`), and the
 * document, now in error, never rendered. Chromium can deliver a `scroll`
 * event (the editor scrolling the cursor into view for an earlier key) after
 * it has inserted a typed character into the DOM but before the
 * `MutationObserver` reports it. `@codemirror/view` before 6.43.15 read that
 * change from its scroll handler with the selection it had cached before the
 * character, so the cursor landed in front of it. Here the same order is
 * made by hand, in a real DOM and deterministically: the browser's part of a
 * keystroke (the text node gains the character, the caret moves past it),
 * then a `scroll` event, synchronously, before any microtask can run.
 */

let view: EditorView | null = null;

afterEach(() => {
  view?.destroy();
  view?.dom.remove();
  view = null;
});

/** The editor reads DOM changes from a scroll event only while its own
 *  `IntersectionObserver` has seen it on screen (a private flag, read here
 *  only to wait for that precondition: without it the test proves nothing). */
function onScreen(v: EditorView): boolean {
  return (v as unknown as { observer: { intersecting: boolean } }).observer.intersecting;
}

describe('editor input (F41)', () => {
  it('a scroll event between a typed character and its mutation record leaves the cursor after the character', async () => {
    const doc = 'db: "Database"\np';
    const parent = document.createElement('div');
    parent.style.cssText = 'position: fixed; inset: 0 auto auto 0; width: 400px; height: 200px';
    document.body.append(parent);
    view = new EditorView({ state: createEditorState(doc, { onDocument: () => undefined }), parent });
    await expect.poll(() => onScreen(view!)).toBe(true);
    view.focus();
    view.dispatch({ selection: { anchor: doc.length } });

    // What the browser does for a typed `a` at the end of the last line.
    const caret = view.domAtPos(doc.length);
    expect(caret.node.nodeType).toBe(Node.TEXT_NODE);
    (caret.node as Text).insertData(caret.offset, 'a');
    getSelection()!.collapse(caret.node, caret.offset + 1);
    window.dispatchEvent(new Event('scroll'));
    await Promise.resolve();

    expect(view.state.doc.toString()).toBe(`${doc}a`);
    expect(view.state.selection.main.head).toBe(doc.length + 1);
  });
});
