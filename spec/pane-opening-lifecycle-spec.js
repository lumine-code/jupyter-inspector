describe("Inspector pane opening ownership", () => {
  let main;

  beforeEach(() => {
    main = require("../lib/main");
    main.initialize();
    main.activate();
  });

  afterEach(() => main.deactivate());

  it("opens immediately before any kernel service is connected", () => {
    lumine.commands.dispatch(lumine.workspace.getElement(), "jupyter-inspector:toggle-focus");
    const pane = main.deserializeInspectorPane();
    const dock = lumine.workspace.getRightDock();
    expect(dock.isContentVisible()).toBeTrue();
    expect(dock.getActivePaneItem()).toBe(pane);
    expect(pane.element.textContent).toContain("Kernel service unavailable");
  });
});
