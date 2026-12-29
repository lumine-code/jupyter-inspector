const { describe, it, afterEach, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { recordRequest, settle } = require("../helpers/request-fixture");
const etch = require("@lumine-code/etch");
const { Inspector, renderResultText } = require("../../lib/inspector");
const outputRenderer = require("../../lib/output-renderer");
const { InspectorStore, buildPythonResultInspectorCode } = require("../../lib/inspector-store");
const InspectorSession = require("../../lib/inspector-session");

// The `jupyter.kernel` surface the session consumes, driven by hand.
function fakeProvider() {
  const callbacks = {
    changed: [],
    removed: [],
  };
  return {
    active: null,
    getActiveKernel() {
      return this.active;
    },
    onDidChangeKernel(callback) {
      callbacks.changed.push(callback);
      return {
        dispose() {},
      };
    },
    onDidRemoveKernel(callback) {
      callbacks.removed.push(callback);
      return {
        dispose() {},
      };
    },
    setActive(kernel) {
      this.active = kernel;
      callbacks.changed.slice().forEach((callback) => callback(kernel));
    },
    remove(kernel) {
      if (this.active === kernel) this.setActive(null);
      callbacks.removed.slice().forEach((callback) => callback(kernel));
    },
  };
}

// A session already bound to one store, for panel specs.
function fakeSession(store) {
  return {
    storeFor: () => store,
    onDidChangeCurrentKernel: () => ({
      dispose() {},
    }),
  };
}

// This panel used to live inside jupyter-repl and reach into its store. It now
// sees a kernel only as `jupyter.kernel` hands it over, so the fake below
// offers exactly that surface — `inspect` returning a promise, `executeWatch`
// taking a callback — and nothing else.

const flush = (component) => etch.updateSync(component);
function fakeKernel(overrides = {}) {
  return {
    language: "python",
    displayName: "Python 3",
    grammar: {
      name: "Python",
      scopeName: "source.python",
    },
    executed: [],
    inspected: [],
    inspectReply: () =>
      Promise.resolve({
        found: true,
        data: {
          "text/plain": "docs",
        },
      }),
    request(specification) {
      return recordRequest(this, specification);
    },
    ...overrides,
    generation: 0,
    onDidChangeGeneration: () => ({
      dispose() {},
    }),
  };
}
describe("inspector store", () => {
  it("refuses an empty expression", async () => {
    const store = new InspectorStore(fakeKernel());
    store.loadExpression("   ");
    await settle();
    assert.equal(store.error, "No code to introspect!");
  });
  it("asks a non-Python kernel about the expression as written", async () => {
    const kernel = fakeKernel({
      language: "julia",
      generation: 0,
      onDidChangeGeneration: () => ({
        dispose() {},
      }),
    });
    const store = new InspectorStore(kernel);
    store.loadExpression("foo");
    await settle();
    assert.deepEqual(kernel.inspected, [
      {
        expression: "foo",
        cursorPos: 3,
      },
    ]);
    assert.deepEqual(kernel.executed, []);
  });
  it("evaluates a Python expression to a name before inspecting it", async () => {
    const kernel = fakeKernel();
    const store = new InspectorStore(kernel);
    store.loadExpression("df.head()");

    // The expression cannot be inspected directly, so it is bound first.
    await settle();
    assert.equal(kernel.executed.length, 1);
    await settle();
    assert.ok(kernel.executed[0].includes("def _jupyter_inspector_eval():"));
    const literal = JSON.stringify("df.head()");
    const embeddedLiteral = JSON.stringify(literal).slice(1, -1);
    assert.equal(
      [literal, embeddedLiteral].some((value) => kernel.executed[0].includes(value)),
      true,
    );
    assert.deepEqual(kernel.inspected, []);
    kernel.lastOnResults({
      stream: "status",
      data: "ok",
    });
    await settle();
    assert.match(kernel.inspected[0].expression, /^__jupyter_inspector_result_[A-Za-z0-9_]+$/);
  });
  it("generates Python whose identifiers are legal", () => {
    const code = buildPythonResultInspectorCode("df", "__jupyter_inspector_result_1");

    // A hyphen here is a SyntaxError, and this code came from a package rename.
    for (const name of code.match(/_{1,2}jupyter[A-Za-z0-9_-]*/g) || []) {
      assert.match(name, /^[A-Za-z_][A-Za-z0-9_]*$/);
    }
    assert.ok(!code.includes("jupyter-"));
  });
  it("asks a Python kernel about a name directly", async () => {
    const kernel = fakeKernel();
    const store = new InspectorStore(kernel);
    store.loadExpression("np.array");
    await settle();
    await Promise.resolve();

    // Nothing to evaluate: a dotted name resolves as written, and the answer's
    // header then carries the real name, not a bound temporary.
    assert.deepEqual(kernel.executed, []);
    await settle();
    assert.deepEqual(kernel.inspected, [
      {
        expression: "np.array",
        cursorPos: 8,
      },
    ]);
    assert.equal(store.text, "docs");
  });
  it("swaps the temporary's name back for the expression", async (t) => {
    const kernel = fakeKernel();
    const store = new InspectorStore(kernel);
    store.loadExpression("make()");
    await settle();
    t.mock.method(kernel, "inspectReply", (name) => {
      return Promise.resolve({
        found: true,
        data: {
          "text/plain": `Signature: ${name}(x)`,
        },
      });
    });
    await settle();
    kernel.lastOnResults({
      stream: "status",
      data: "ok",
    });
    await settle();
    await Promise.resolve();
    await Promise.resolve();
    const inspectedName = kernel.inspected[0].expression;
    assert.match(inspectedName, /^__jupyter_inspector_result_[A-Za-z0-9_]+$/);
    assert.equal(store.text, "Signature: make()(x)");
  });
  it("scrubs the temporary name literally in rich inspection results", async () => {
    const kernel = fakeKernel({
      inspectReply: (name) => ({ found: true, data: { "text/markdown": ["**", name, "**"] } }),
    });
    const store = new InspectorStore(kernel);
    try {
      store.loadExpression('make("$&")');
      await settle();
      kernel.lastOnResults({ stream: "status", data: "ok" });
      await settle();
      assert.equal(store.mime, "text/markdown");
      assert.equal(store.text, '**make("$&")**');
      assert.equal(kernel.inspected.length, 1);
      assert.equal(kernel.executed.length, 2);
      assert.match(kernel.executed[1], /^globals\(\)\.pop/);
    } finally {
      store.destroy();
    }
  });
  it("surfaces an execution error instead of a result", async () => {
    const kernel = fakeKernel();
    const store = new InspectorStore(kernel);
    store.loadExpression("boom()");
    await settle();
    kernel.lastOnResults({
      output_type: "error",
      ename: "NameError",
      evalue: "boom",
      traceback: [],
    });
    await settle();
    assert.equal(store.error, "NameError: boom");
    assert.equal(store.text, null);
  });
  it("announces each change", async () => {
    const store = new InspectorStore(fakeKernel());
    let calls = 0;
    const subscription = store.onDidUpdate(() => calls++);
    store.setExpression("df");
    await settle();
    store.setError("nope");
    await settle();
    assert.equal(calls, 2);
    subscription.dispose();
    await settle();
  });
  it("shows a rejected inspection as an error and ends loading", async () => {
    const store = new InspectorStore(
      fakeKernel({
        inspectReply: () => Promise.reject(new Error("Kernel restarted")),
      }),
    );
    store.loadExpression("value");
    await settle();
    await Promise.resolve();
    assert.equal(store.error, "Kernel restarted");
    assert.equal(store.loading, false);
    store.destroy();
    await settle();
  });
  it("ignores an older inspection after a newer empty request", async () => {
    let finish;
    const store = new InspectorStore(
      fakeKernel({
        inspectReply: () => new Promise((resolve) => (finish = resolve)),
      }),
    );
    store.loadExpression("value");
    await settle();
    store.loadExpression("");
    await settle();
    finish({
      found: true,
      data: {
        "text/plain": "old docs",
      },
    });
    await settle();
    await Promise.resolve();
    assert.equal(store.error, "No code to introspect!");
    assert.equal(store.text, null);
    store.destroy();
    await settle();
  });
  it("cleans a superseded evaluation once across all of its late messages", async () => {
    const kernel = fakeKernel();
    const store = new InspectorStore(kernel);
    store.loadExpression("make()");
    await settle();
    const earlier = kernel.lastOnResults;
    store.loadExpression("other");
    await settle();
    earlier({
      output_type: "stream",
      text: "late",
    });
    await settle();
    earlier({
      stream: "status",
      data: "ok",
    });
    await settle();
    earlier({
      output_type: "status",
      execution_state: "idle",
    });
    await settle();
    assert.equal(kernel.executed.filter((code) => code.startsWith("globals().pop")).length, 1);
    store.destroy();
    await settle();
  });
  it("ignores a revoked wrapper's rejected cleanup after destruction", async () => {
    const kernel = fakeKernel();
    const store = new InspectorStore(kernel);
    store.loadExpression("make()");
    kernel.destroyed = true;
    store.destroy();
    await settle();
    assert.equal(kernel.executed.length, 1);
  });
  it("cleans a destroyed store's late result through its original live kernel", async () => {
    const kernel = fakeKernel();
    const replacement = fakeKernel();
    const store = new InspectorStore(kernel);
    store.loadExpression("make()");
    await settle();
    const deliver = kernel.lastOnResults;
    store.destroy();
    await settle();
    store.kernel = replacement;
    deliver({
      stream: "status",
      data: "ok",
    });
    await settle();
    deliver({
      output_type: "status",
      execution_state: "idle",
    });
    await settle();
    assert.equal(kernel.executed.filter((code) => code.startsWith("globals().pop")).length, 1);
    assert.deepEqual(replacement.executed, []);
    assert.equal(store.text, null);
  });
  it("keeps independent stores' temporary names distinct on a shared kernel", async () => {
    const kernel = fakeKernel();
    const first = new InspectorStore(kernel);
    const second = new InspectorStore(kernel);
    first.loadExpression("first()");
    await settle();
    const firstReply = kernel.lastOnResults;
    second.loadExpression("second()");
    await settle();
    const secondReply = kernel.lastOnResults;
    firstReply({
      stream: "status",
      data: "ok",
    });
    await settle();
    secondReply({
      stream: "status",
      data: "ok",
    });
    await settle();
    const names = kernel.inspected.map((request) => request.expression);
    assert.equal(names.length, 2);
    assert.notEqual(names[0], names[1]);
    assert.equal(
      names.every((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)),
      true,
    );
    first.destroy();
    await settle();
    second.destroy();
    await settle();
  });
  it("cleans the temporary when its inspection rejects", async () => {
    const kernel = fakeKernel({
      inspectReply: () => Promise.reject(new Error("Inspect failed")),
    });
    const store = new InspectorStore(kernel);
    store.loadExpression("make()");
    await settle();
    kernel.lastOnResults({
      stream: "status",
      data: "ok",
    });
    await settle();
    await Promise.resolve();
    assert.equal(store.error, "Inspect failed");
    assert.equal(kernel.executed.filter((code) => code.startsWith("globals().pop")).length, 1);
    store.destroy();
    await settle();
  });
});
describe("inspector session", () => {
  it("keeps one store per kernel and swaps with the active one", async () => {
    const session = new InspectorSession();
    const provider = fakeProvider();
    const a = fakeKernel({
      displayName: "A",
    });
    const b = fakeKernel({
      displayName: "B",
    });
    provider.active = a;
    session.setProvider(provider);
    await settle();
    session.storeFor().setText("docs of A");
    await settle();
    provider.setActive(b);
    await settle();
    assert.equal(session.storeFor().text, null);
    session.storeFor().setText("docs of B");

    // Coming back to A shows what A remembered.
    await settle();
    provider.setActive(a);
    await settle();
    assert.equal(session.storeFor().text, "docs of A");
    session.destroy();
    await settle();
  });
  it("drops a kernel store when the kernel goes", async () => {
    const session = new InspectorSession();
    const provider = fakeProvider();
    const a = fakeKernel();
    provider.active = a;
    session.setProvider(provider);
    await settle();
    session.storeFor().setText("gone soon");
    await settle();
    provider.remove(a);
    await settle();
    assert.equal(session.kernel, null);
    assert.equal(session.stores.size, 0);
    session.destroy();
    await settle();
  });
  it("typesets only the current kernel's help and cancels work immediately on a kernel switch", async (t) => {
    const provider = fakeProvider();
    const session = new InspectorSession();
    const a = fakeKernel();
    const b = fakeKernel();
    provider.active = a;
    session.setProvider(provider);
    const source = session.storeFor();
    const first = Promise.withResolvers();
    const markdown = t.mock.method(lumine.tools.markdown, "renderAsync", () => first.promise);
    source.setText("$a$", "text/markdown");
    const panel = new Inspector({ session });
    try {
      flush(panel);
      assert.equal(markdown.mock.callCount(), 1);
      const ready = panel.refs.rich.ready;
      provider.setActive(b);
      assert.equal(markdown.mock.calls[0].arguments[1].signal.aborted, true);
      session.storeFor().setText("current B");
      flush(panel);
      first.resolve("<strong>retired A</strong>");
      await ready;
      assert.equal(panel.element.querySelector(".inspector-text").textContent, "current B");
      source.setText("$inactive$", "text/markdown");
      flush(panel);
      assert.equal(markdown.mock.callCount(), 1);
      assert.equal(a.inspected.length + b.inspected.length, 0);
    } finally {
      await panel.destroy();
      session.destroy();
    }
  });
  it("drops the previous provider's stores and ignores its late events", async () => {
    const session = new InspectorSession();
    const first = fakeProvider();
    const second = fakeProvider();
    first.active = fakeKernel();
    second.active = fakeKernel();
    session.setProvider(first);
    await settle();
    const originalStore = session.storeFor();
    session.setProvider(second);
    await settle();
    first.setActive(fakeKernel());
    await settle();
    assert.equal(originalStore.destroyed, true);
    assert.equal(session.kernel, second.active);
    assert.equal(session.stores.size, 0);
    session.destroy();
    await settle();
  });
});
describe("inspector result text rendering", () => {
  let renderer;
  afterEach(() => {
    renderer?.dispose();
    renderer = null;
  });
  it("colours and truncates through jupyter.output when the service is there", async () => {
    renderer = outputRenderer.consume({
      truncateOutput: (text) => ({
        text: text.slice(0, 4),
        truncated: true,
      }),
      ansiNodes: (text) => `ansi(${text})`,
    });
    await settle();
    const node = renderResultText("Signature: np.array");
    assert.equal(node.props.className, "inspector-text");
    assert.equal(node.children[0].text, "ansi(Sign)");
    assert.equal(node.children[1].props.className, "output-truncated");
  });
  it("themes only ANSI foreground runs without changing the provider's styles", () => {
    const style = Object.freeze({ fontWeight: "bold", color: "red" });
    const foreground = etch.dom.span({ style }, "name");
    const background = etch.dom.span({ style: { backgroundColor: "yellow" } }, "value");
    renderer = outputRenderer.consume({
      truncateOutput: (text) => ({ text, truncated: false }),
      ansiNodes: () => [foreground, " = ", background],
    });
    const result = {
      render: () => renderResultText("name = value"),
      update: () => etch.update(result),
    };
    etch.initialize(result);
    try {
      const { element } = result;
      element.style.color = "rgb(80, 90, 100)";
      window.attachToDOM(element);
      const [name, value] = element.children;
      assert.equal(element.textContent, "name = value");
      for (const color of ["rgb(20, 40, 60)", "rgb(180, 200, 220)"]) {
        element.style.setProperty("--text-color-info", color);
        assert.equal(getComputedStyle(name).color, color);
        assert.equal(getComputedStyle(name).fontWeight, "700");
        assert.equal(getComputedStyle(value).color, "rgb(80, 90, 100)");
        assert.equal(getComputedStyle(value).backgroundColor, "rgb(255, 255, 0)");
      }
      assert.equal(foreground.props.style, style);
    } finally {
      etch.destroySync(result);
    }
  });
  it("strips colour escapes without the service", () => {
    const esc = String.fromCharCode(27);
    const node = renderResultText(`${esc}[31mSignature:${esc}[39m np`);
    assert.equal(node.props.className, "inspector-text");
    assert.equal(node.children[0].text, "Signature: np");
  });
});
describe("inspector panel", () => {
  let component;
  let store;
  beforeEach(() => {
    store = new InspectorStore(fakeKernel());
    component = new Inspector({
      session: fakeSession(store),
      watchEditor: () => {},
    });
    flush(component);
  });
  afterEach(() => {
    component?.destroy();
    component = null;
  });
  it("says nothing is loaded before anything is", () => {
    assert.ok(
      component.element
        .querySelector(".panel-empty-state")
        .textContent.includes("No inspection loaded"),
    );
  });
  it("confines the empty state to the result body and removes it for loading, errors and results", () => {
    const empty = () => component.element.querySelector(".panel-empty-state");
    assert.equal(empty().contains(component.element.querySelector(".inspector-controls")), false);
    store.loading = true;
    flush(component);
    assert.equal(empty(), null);
    assert.equal(
      component.element.querySelector(".dock-loading").textContent,
      "Loading inspection…",
    );
    store.loading = false;
    store.setError("Inspection failed");
    flush(component);
    assert.equal(empty(), null);
    assert.equal(component.element.querySelector(".text-error").textContent, "Inspection failed");
    store.setText("Signature: function()");
    flush(component);
    assert.equal(empty(), null);
    assert.ok(
      component.element.querySelector(".inspector-result").textContent.includes("Signature:"),
    );
    store.text = null;
    flush(component);
    assert.equal(empty().textContent, "No inspection loaded.");
  });
  it("keeps the previous answer through a refresh of the same expression only", async () => {
    const reply = Promise.withResolvers();
    store.kernel.inspectReply = () => reply.promise;
    store.setExpression("task");
    store.setText("earlier answer");
    flush(component);
    const original = component.element.querySelector(".inspector-result");
    const control = component.refs.expression.editor;
    store.refresh();
    flush(component);
    assert.equal(component.element.getAttribute("aria-busy"), "true");
    assert.ok(component.element.querySelector(".inspector-result") === original);
    assert.equal(original.textContent, "earlier answer");
    assert.equal(component.element.querySelector(".dock-loading"), null);
    assert.ok(component.element.querySelector(".dock-refresh-progress"));
    assert.ok(component.refs.expression.editor === control);

    reply.resolve({ found: true, data: { "text/plain": "new answer" } });
    await globalThis.conditionPromise(() => !store.loading);
    flush(component);
    assert.equal(component.element.getAttribute("aria-busy"), "false");
    assert.equal(component.element.querySelector(".inspector-result").textContent, "new answer");

    const next = Promise.withResolvers();
    store.kernel.inspectReply = () => next.promise;
    store.loadExpression("other");
    flush(component);
    assert.equal(component.element.querySelector(".inspector-result"), null);
    assert.ok(component.element.querySelector(".dock-loading"));
    store.setExpression("edited");
    next.resolve({ found: true, data: { "text/plain": "stale" } });
    await settle();
    flush(component);
    assert.equal(component.element.getAttribute("aria-busy"), "false");
    assert.equal(component.element.querySelector(".inspector-result"), null);
  });
  it("offers an expression editor", () => {
    assert.ok(component.element.querySelector("lumine-text-editor.inspector-expression"));
  });
  it("shows a result once one arrives", async () => {
    store.setText("the docstring");
    await settle();
    flush(component);
    await settle();
    assert.ok(
      component.element.querySelector(".inspector-result").textContent.includes("the docstring"),
    );
  });
  it("renders Markdown equations from the original inspect reply without loading HTML or images", async (t) => {
    const render = t.mock.method(lumine.tools.markdown, "renderAsync");
    store.kernel.inspectReply = () => ({
      found: true,
      data: {
        "text/markdown": [
          "**Value** $x_1$\n\n",
          "$$\\frac{a}{b}$$\n\n",
          "<script>raw</script> ![label](https://example.invalid/a.png)",
        ],
        "text/latex": "$z$",
        "text/html": "<b>ignored</b>",
        "text/plain": "fallback",
      },
    });
    store.loadExpression("symbol");
    await settle();
    flush(component);
    await component.refs.rich.ready;
    const result = component.element.querySelector(".inspector-markup");
    assert.equal(result.querySelector("strong").textContent, "Value");
    assert.ok(result.querySelector(".lumine-math-inline svg path"));
    assert.ok(result.querySelector(".lumine-math-display svg path"));
    assert.equal(result.querySelector("script, img, b, [data-mjx-error]"), null);
    assert.equal(result.hasAttribute("aria-busy"), false);
    flush(component);
    assert.equal(render.mock.callCount(), 1);
    assert.equal(store.kernel.inspected.length, 1);
    assert.deepEqual(store.kernel.executed, []);
  });
  it("typesets a LaTeX-only reply and treats its surrounding text as literal", async () => {
    store.kernel.inspectReply = () => ({
      found: true,
      data: { "text/latex": ["<b>Label</b> $x", "^2$"] },
    });
    store.loadExpression("symbol");
    await settle();
    flush(component);
    await component.refs.rich.ready;
    assert.equal(store.error, null);
    const result = component.element.querySelector(".inspector-markup");
    assert.equal(result.querySelector("b"), null);
    assert.match(result.textContent, /<b>Label<\/b>/);
    assert.ok(result.querySelector('.lumine-math[data-tex="x^2"] svg path'));
    assert.equal(store.kernel.inspected.length, 1);
  });
  it("keeps oversized rich input out of the parser and dollar signs literal in plain text", async (t) => {
    const markdown = t.mock.method(lumine.tools.markdown, "renderAsync");
    const latex = t.mock.method(lumine.tools.math, "renderLatexRuns");
    store.kernel.inspectReply = () => ({
      found: true,
      data: {
        "text/markdown": "$x$" + " ".repeat(1024 * 1024),
        "text/latex": Array(100001).fill("$x$"),
        "text/plain": "Cost $5 or $10 with $x$",
      },
    });
    store.loadExpression("symbol");
    await settle();
    flush(component);
    assert.equal(
      component.element.querySelector(".inspector-text").textContent,
      "Cost $5 or $10 with $x$",
    );
    assert.equal(markdown.mock.callCount(), 0);
    assert.equal(latex.mock.callCount(), 0);
  });
  it("retires stale conversions, preserves replacements and cancels a closing pane", async (t) => {
    const earlier = Promise.withResolvers();
    const latest = Promise.withResolvers();
    const requests = [];
    t.mock.method(lumine.tools.markdown, "renderAsync", (source, { signal }) => {
      requests.push(signal);
      return source === "$a$" ? earlier.promise : latest.promise;
    });
    store.setText("$a$", "text/markdown");
    flush(component);
    const first = component.refs.rich.ready;
    store.setText("$b$", "text/markdown");
    assert.equal(requests[0].aborted, true);
    flush(component);
    latest.resolve("<strong>current</strong>");
    await component.refs.rich.ready;
    earlier.resolve("<strong>retired</strong>");
    await first;
    assert.equal(component.element.querySelector("strong").textContent, "current");
    const waiting = Promise.withResolvers();
    const render = t.mock.method(lumine.tools.math, "renderLatexRuns", () => waiting.promise);
    store.setText("$z$", "text/latex");
    flush(component);
    const last = component.refs.rich.ready;
    const signal = render.mock.calls[0].arguments[1].signal;
    const destroyed = component.destroy();
    component = null;
    assert.equal(signal.aborted, true);
    waiting.reject(new Error("retired"));
    await Promise.all([last, destroyed]);
  });
  it("shows literal source if typesetting fails and recovers on the next answer", async (t) => {
    t.mock.method(lumine.tools.math, "renderLatexRuns", async () => {
      throw new Error("unavailable");
    });
    store.setText("<b>$x$</b>", "text/latex");
    flush(component);
    await component.refs.rich.ready;
    const markup = component.element.querySelector(".inspector-markup");
    assert.equal(markup.textContent, "<b>$x$</b>");
    assert.equal(markup.querySelector("b"), null);
    store.setText("ordinary docs");
    flush(component);
    assert.equal(component.element.querySelector(".inspector-text").textContent, "ordinary docs");
  });
  it("shows an error in place of a result", async () => {
    store.setError("No code to introspect!");
    await settle();
    flush(component);
    await settle();
    assert.equal(
      component.element.querySelector(".text-error").textContent,
      "No code to introspect!",
    );
  });
  it("says no kernel is running when none is", async () => {
    const bare = new Inspector({
      session: fakeSession(null),
      watchEditor: () => {},
    });
    flush(bare);
    await settle();
    assert.ok(
      bare.element.querySelector("ul.background-message").textContent.includes("No kernel running"),
    );
    assert.equal(bare.element.querySelector("lumine-text-editor"), null);
    bare.destroy();
    await settle();
  });
});
describe("inspector pane", () => {
  const InspectorPane = require("../../lib/inspector-pane");

  window.itWithDocumentFocus(
    "leaves newer focus alone and cancels a pending handoff on close",
    async () => {
      const pane = new InspectorPane(fakeSession(new InspectorStore(fakeKernel())), () => {});
      try {
        const other = document.createElement("button");
        window.attachToDOM(pane.element);
        window.attachToDOM(other);
        pane.element.focus();
        assert.equal(pane.focusFrame.pending, true);
        other.focus();
        await window.waitForFrames(() => !pane.focusFrame.pending);
        assert.equal(document.activeElement, other);
        pane.element.focus();
        assert.equal(pane.focusFrame.pending, true);
        pane.destroy();
        assert.equal(pane.focusFrame.pending, false);
      } finally {
        pane.destroy();
      }
    },
  );

  // Losing the kernel service destroys the item directly rather than through
  // `pane.destroyItem`, and a pane only drops an item that tells it so.
  it("leaves no tab behind when destroyed directly", async () => {
    const pane = new InspectorPane(fakeSession(new InspectorStore(fakeKernel())), () => {});
    const workspacePane = lumine.workspace.getRightDock().getActivePane();
    workspacePane.addItem(pane);
    await settle();
    assert.ok(workspacePane.getItems().includes(pane));
    pane.destroy();
    await settle();
    assert.ok(!workspacePane.getItems().includes(pane));
  });
  it("survives being destroyed twice", async () => {
    const pane = new InspectorPane(fakeSession(new InspectorStore(fakeKernel())), () => {});
    pane.destroy();
    await settle();
    assert.doesNotThrow(() => pane.destroy());
  });
});
