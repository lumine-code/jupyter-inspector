const { mock, describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter, TextBuffer } = require("lumine");
const etch = require("@lumine-code/etch");
function giantSource() {
  let source = TextBuffer.createTextSnapshot("x".repeat(32768));
  while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
  return source;
}
function kernel() {
  const requests = [];
  return {
    language: "javascript",
    generation: 1,
    requests,
    onDidChangeGeneration: () => ({ dispose() {} }),
    request: mock.fn((specification) => {
      let resolve;
      const request = {
        specification,
        done: new Promise((finish) => {
          resolve = finish;
        }),
        dispose: mock.fn(),
        resolve: (value) => resolve(value),
      };
      requests.push(request);
      return request;
    }),
  };
}

describe("Inspector source-backed input budget", () => {
  let panel,
    stores = [],
    events;
  beforeEach(() => {
    events = new Emitter();
  });
  afterEach(async () => {
    if (panel) await panel.destroy();
    for (const store of stores) store.destroy();
    stores = [];
    events.dispose();
    panel = null;
  });
  function storeFor(target) {
    const { InspectorStore } = require("../../lib/inspector-store");
    const store = new InspectorStore(target);
    stores.push(store);
    return store;
  }
  function mount(active) {
    const { Inspector } = require("../../lib/inspector");
    panel = new Inspector({
      session: {
        storeFor: () => active.value,
        onDidChangeCurrentKernel: (callback) => events.on("kernel", callback),
      },
    });
    return panel.refs.expression.editor;
  }

  it("cancels pending work and blocks both confirm and refresh without reading a giant draft", async (t) => {
    const target = kernel(),
      store = storeFor(target),
      editor = mount({ value: store });
    store.loadExpression("previous");
    const source = giantSource(),
      original = editor.getText;
    t.mock.method(editor, "getText", () => {
      if (editor.getBuffer().getLength() > 65536) throw new Error("oversized expression was read");
      return original.call(editor);
    });
    editor.getBuffer().setText(source);
    etch.updateSync(panel);
    assert.ok(target.requests[0].dispose.mock.callCount() > 0);
    assert.equal(store.expressionSource.equals(source), true);
    assert.equal(panel.element.querySelector(".input-budget-error").hidden, false);
    store.refresh();
    lumine.commands.dispatch(editor.element, "core:confirm");
    assert.equal(target.request.mock.callCount(), 1);
    target.requests[0].resolve({
      status: "ok",
      data: { found: true, data: { "text/plain": "stale" } },
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(store.text, null);
    assert.ok(store.error.includes("65536"));
    editor.setText("current");
    etch.updateSync(panel);
    assert.equal(store.expression, "current");
    assert.equal(panel.element.querySelector(".input-budget-error").hidden, true);
    lumine.commands.dispatch(editor.element, "core:confirm");
    assert.equal(target.request.mock.callCount(), 2);
    assert.equal(target.requests[1].specification.code, "current");
  });

  it("does not replace the whole input during a source-backed keystroke echo", (t) => {
    const store = storeFor(kernel());
    store.setExpression("hello");
    const editor = mount({ value: store });
    const change = t.mock.fn();
    const subscription = editor.getBuffer().onWillChange(change);
    editor.setCursorBufferPosition([0, 2]);
    editor.insertText("X");
    etch.updateSync(panel);
    assert.equal(change.mock.callCount(), 1);
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 3]);
    editor.undo();
    etch.updateSync(panel);
    assert.equal(editor.getText(), "hello");
    subscription.dispose();
  });

  it("retains independent complete drafts across kernel switches and panel recreation", async () => {
    const first = storeFor(kernel()),
      second = storeFor(kernel()),
      active = { value: first };
    let editor = mount(active);
    const source = giantSource();
    editor.getBuffer().setText(source);
    etch.updateSync(panel);
    second.setExpression("second");
    active.value = second;
    events.emit("kernel");
    etch.updateSync(panel);
    editor = panel.refs.expression.editor;
    assert.equal(editor.getText(), "second");
    active.value = first;
    events.emit("kernel");
    etch.updateSync(panel);
    assert.equal(panel.refs.expression.editor.getBuffer().getTextSnapshot().equals(source), true);
    await panel.destroy();
    panel = null;
    editor = mount(active);
    assert.equal(editor.getBuffer().getTextSnapshot().equals(source), true);
    assert.equal(panel.element.querySelector(".input-budget-error").hidden, false);
  });

  it("preflights explicit expression snapshots and generated Python before string expansion", () => {
    const target = kernel(),
      store = storeFor(target),
      source = giantSource();
    store.loadExpression(source);
    store.refresh();
    assert.equal(store.expressionSource.equals(source), true);
    assert.equal(target.request.mock.callCount(), 0);
    assert.throws(() => store.expression, /65536/);
    const { buildPythonResultInspectorCode } = require("../../lib/inspector-store");
    assert.throws(() => buildPythonResultInspectorCode("x".repeat(65537), "result"), /65536/);
  });

  it("rejects excessive result-name expansion before allocating the expanded presentation", async () => {
    const target = kernel(),
      store = storeFor(target);
    const request = store._inspectExpression(store._requestId, "temp", 4, {
      from: "temp",
      to: "x".repeat(65536),
    });
    target.requests[0].resolve({
      status: "ok",
      data: { found: true, data: { "text/plain": "temp".repeat(1000) } },
    });
    await request;
    assert.equal(store.text, null);
    assert.ok(store.error.includes("presentation budget"));
  });
});
