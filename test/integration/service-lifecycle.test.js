const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable } = require("lumine");

describe("inspector service replacement", () => {
  let main;
  beforeEach(() => {
    main = require("../../lib/main");
    main.initialize();
    main.activate();
  });
  afterEach(() => main.deactivate());

  function provider() {
    return {
      getActiveKernel: () => null,
      onDidChangeKernel: () => new Disposable(),
      onDidRemoveKernel: () => new Disposable(),
    };
  }

  it("keeps the newer kernel provider when the old one detaches", async () => {
    const pane = main.deserializeInspectorPane();
    const original = main.consumeJupyterKernel(provider());
    const next = provider();
    const replacement = main.consumeJupyterKernel(next);
    await Promise.resolve();
    original.dispose();
    assert.notEqual(pane.destroyed, true);
    assert.equal(pane.component.session.provider, next);
    replacement.dispose();
    assert.notEqual(pane.destroyed, true);
    assert.equal(pane.component.session.provider, null);
  });

  it("keeps the newer output renderer when the old one detaches", () => {
    const renderer = require("../../lib/output-renderer");
    const original = main.consumeJupyterOutput({});
    const next = {};
    const replacement = main.consumeJupyterOutput(next);
    original.dispose();
    assert.equal(renderer.get(), next);
    replacement.dispose();
    assert.equal(renderer.get(), null);
  });
});
