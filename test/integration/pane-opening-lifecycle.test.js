const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Inspector pane opening ownership", () => {
  let main;

  beforeEach(() => {
    main = require("../../lib/main");
    main.initialize();
    main.activate();
  });

  afterEach(() => main.deactivate());

  it("opens immediately before any kernel service is connected", () => {
    lumine.commands.dispatch(lumine.workspace.getElement(), "jupyter-inspector:toggle-focus");
    const pane = main.deserializeInspectorPane();
    const dock = lumine.workspace.getRightDock();
    assert.equal(dock.isContentVisible(), true);
    assert.equal(dock.getActivePaneItem(), pane);
    assert.ok(pane.element.textContent.includes("Kernel service unavailable"));
  });
});
