const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Emitter } = require("lumine");
const { ipcRenderer } = require("electron");
const InspectorPane = require("../../lib/inspector-pane");

describe("Inspector scrollbar navigation", () => {
  let pane, events, store, controller, bindings;

  beforeEach(async () => {
    bindings = lumine.keymaps.add(
      "inspector-scrollbar-keyboard-spec",
      lumine.keymaps.readKeymap(path.join(__dirname, "../../keymaps/main.json")),
    );
    events = new Emitter();
    store = {
      expression: "value",
      text: Array.from({ length: 80 }, (_, index) => `Help line ${index}`).join("\n"),
      loading: false,
      error: null,
      setExpression() {},
      loadExpression() {},
      onDidUpdate: (callback) => events.on("update", callback),
    };
    pane = new InspectorPane({
      storeFor: () => store,
      onDidChangeCurrentKernel: () => ({ dispose() {} }),
    });
    const workspaceElement = lumine.views.getView(lumine.workspace);
    workspaceElement.append(pane.element);
    window.attachToDOM(workspaceElement);
    const body = pane.element.querySelector(".inspector-body");
    body.style.cssText = "height:64px;overflow:auto;line-height:20px;white-space:pre";
    controller = lumine.scrollbars.attach(body, {
      kind: "panel",
      layout: "overlay",
      policy: "hover",
      focusOwner: pane.element,
    });
    await window.waitForFrames(() => controller.publicGeometry?.canScrollVertically, {
      description: "the inspection body to have measured overflowing help text",
    });
  });

  afterEach(() => {
    controller?.dispose();
    pane?.destroy();
    bindings?.dispose();
    events?.dispose();
  });

  it("uses normal and precise steps in the result body without binding the expression editor", async () => {
    const body = pane.element.querySelector(".inspector-body");
    const expression = pane.element.querySelector(".inspector-expression");
    lumine.config.set("editor.smoothScrolling", false);
    assert.equal(lumine.commands.canDispatch(expression, "core:scroll-down"), false);
    await lumine.commands.dispatch(body, "core:scroll-down");
    assert.ok(Math.abs(body.scrollTop - body.clientHeight / 4) <= 1);
    await lumine.commands.dispatch(body, "core:scroll-up-precisely");
    assert.ok(Math.abs(body.scrollTop - (3 * body.clientHeight) / 16) <= 1);
  });

  it("keeps Inspector arrow scrolling on cores without shared scroll steps", (t) => {
    const scrollbars = lumine.scrollbars;
    const original = Object.getOwnPropertyDescriptor(scrollbars, "createPageScroller");
    const bind = t.mock.method(scrollbars, "bindNavigation");
    Object.defineProperty(scrollbars, "createPageScroller", {
      value: undefined,
      configurable: true,
    });
    let legacyPane;
    try {
      legacyPane = new InspectorPane({
        storeFor: () => store,
        onDidChangeCurrentKernel: () => ({ dispose() {} }),
      });
      pane.element.parentElement.append(legacyPane.element);
      const body = legacyPane.element.querySelector(".inspector-body");
      body.style.cssText = "height:64px;overflow:auto;line-height:20px;white-space:pre";

      assert.equal(bind.mock.callCount(), 0);
      lumine.commands.dispatch(body, "jupyter-inspector:scroll-down");
      assert.equal(body.scrollTop, 60);
    } finally {
      legacyPane?.destroy();
      if (original) Object.defineProperty(scrollbars, "createPageScroller", original);
      else delete scrollbars.createPageScroller;
    }
  });

  async function focusForKeyboard(element) {
    await ipcRenderer.invoke("lumine:window", "focus");
    await window.waitForFrames(() => document.hasFocus(), {
      description: "trusted Inspector keyboard input to belong to the spec window",
    });
    element.focus({ preventScroll: true });
    assert.equal(
      document.activeElement === element || element.contains(document.activeElement),
      true,
    );
  }

  async function key(keyCode) {
    for (const type of ["keyDown", "keyUp"])
      await ipcRenderer.invoke("lumine:window", "sendInputEvent", { type, keyCode });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }

  for (const [command, direction] of [
    ["jupyter-inspector:scroll-up", -1],
    ["jupyter-inspector:scroll-down", 1],
  ]) {
    it(`reveals only the body for ${command}, including its unchanged boundary`, (t) => {
      const body = pane.element.querySelector(".inspector-body");
      const reveal = t.mock.method(lumine.scrollbars, "reveal");
      body.scrollTop = 100;
      const before = body.scrollTop;

      lumine.commands.dispatch(body, command);

      assert.equal(body.scrollTop, before + direction * 60);
      assert.deepEqual(
        reveal.mock.calls.map((call) => call.arguments),
        [[body]],
      );
      assert.equal(controller.activity.active, true);
      assert.equal(controller.layer.classList.contains("is-revealed"), true);

      body.scrollTop = direction < 0 ? 0 : body.scrollHeight - body.clientHeight;
      const boundary = body.scrollTop;
      controller.activity.clear();
      reveal.mock.resetCalls();
      lumine.commands.dispatch(body, command);

      assert.equal(body.scrollTop, boundary);
      assert.deepEqual(
        reveal.mock.calls.map((call) => call.arguments),
        [[body]],
      );
      assert.equal(controller.activity.active, true);
    });
  }

  it("uses the shipped body arrow shortcuts without scrolling from the expression editor", async (t) => {
    const body = pane.element.querySelector(".inspector-body");
    await focusForKeyboard(body);
    const reveal = t.mock.method(lumine.scrollbars, "reveal");
    const scroll = t.mock.method(pane, "scroll");
    body.scrollTop = 0;

    await key("Up");
    assert.equal(body.scrollTop, 0);
    assert.deepEqual(
      reveal.mock.calls.map((call) => call.arguments),
      [[body]],
    );
    assert.equal(controller.activity.active, true);

    reveal.mock.resetCalls();
    scroll.mock.resetCalls();
    await key("Down");
    assert.equal(body.scrollTop, 60);
    assert.deepEqual(
      reveal.mock.calls.map((call) => call.arguments),
      [[body]],
    );
    assert.equal(scroll.mock.callCount(), 1);

    const expression = pane.component.refs.expression.editor.element;
    await focusForKeyboard(expression);
    reveal.mock.resetCalls();
    scroll.mock.resetCalls();
    await key("Down");
    await key("Up");
    assert.equal(body.scrollTop, 60);
    assert.equal(scroll.mock.callCount(), 0);
    assert.equal(
      reveal.mock.calls.map((call) => call.arguments).some(([target]) => target === body),
      false,
    );
  });

  it("keeps result rendering, restored offsets and wheel/scroll events from renewing activity", async (t) => {
    const body = pane.element.querySelector(".inspector-body");
    lumine.commands.dispatch(body, "jupyter-inspector:scroll-down");
    const deadline = controller.activity.deadline;
    const reveal = t.mock.method(lumine.scrollbars, "reveal");
    store.text += "\nNew inspection text";
    events.emit("update");
    body.scrollTop = 200;
    body.dispatchEvent(new Event("scroll"));
    body.dispatchEvent(new WheelEvent("wheel", { deltaY: 20, bubbles: true }));
    await pane.component.update();

    assert.equal(reveal.mock.callCount(), 0);
    assert.equal(controller.activity.deadline, deadline);
  });

  it("does not signal an empty, missing or destroyed inspection body", async (t) => {
    store = null;
    await pane.component.update();
    const body = pane.element.querySelector(".inspector-body");
    assert.equal(body.classList.contains("panel-empty-state"), true);
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    lumine.commands.dispatch(body, "jupyter-inspector:scroll-down");
    assert.equal(reveal.mock.callCount(), 0);

    body.remove();
    pane.scroll(null, 1);
    assert.equal(reveal.mock.callCount(), 0);
    pane.element.append(body);
    pane.destroy();
    pane.scroll(null, -1);
    assert.equal(reveal.mock.callCount(), 0);
  });
});
