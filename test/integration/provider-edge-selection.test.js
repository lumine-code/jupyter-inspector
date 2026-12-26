const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { CompositeDisposable, Disposable, Emitter } = require("lumine");
const { recordRequest, createOutputAccumulator } = require("../helpers/request-fixture");
describe("jupyter-inspector surviving service connections", () => {
  let editor, pane, leases, kernel;
  const flush = () =>
    new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    t.mock.method(lumine.clipboard, "write", () => {});
    leases = [];
    window.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("jupyter-inspector");
    editor = await lumine.workspace.open();
    editor.setText("value");
    editor.selectAll();
    kernel = makeKernel("owned");
  });
  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    pane?.destroy();
    editor?.destroy();
    if (lumine.packages.isPackageLoaded("jupyter-inspector"))
      await lumine.packages.unloadPackage("jupyter-inspector");
    await lumine.fileWatchClient.settlePendingTeardown();
  });
  function makeKernel(name) {
    return {
      id: name,
      generation: 0,
      language: "javascript",
      grammar: lumine.grammars.nullGrammar,
      requests: [],
      request(specification) {
        return recordRequest(this, specification);
      },
      onDidChangeGeneration: () => new Disposable(),
      onDidBecomeIdle: () => new Disposable(),
    };
  }
  function provider(target = kernel) {
    return {
      getActiveKernel: () => target,
      getKernelForEditor: () => target,
      onDidChangeKernel: () => new Disposable(),
      onDidRemoveKernel: () => new Disposable(),
    };
  }
  function context() {
    return {
      getFocusedEditor: (event) =>
        event?.target?.closest?.("lumine-text-editor")?.getModel?.() || editor,
      getExpressionAtCursor: (target) => target.getSelectedText(),
    };
  }
  function output(prefix) {
    const etch = require("@lumine-code/etch");
    return {
      createOutputAccumulator,
      truncateOutput: (text) => ({ text, truncated: false }),
      ansiNodes: (text) => prefix + text,
      normalizeOutput: (value) => value,
      renderDisplay: (value) => etch.dom("pre", {}, prefix + (value.text || "")),
    };
  }
  function provide(name, payload) {
    const lease = lumine.packages.serviceHub.provide(name, "1.0.0", payload);
    leases.push(lease);
    return lease;
  }
  async function run(target = kernel) {
    const previous = target.requests.length;
    await lumine.commands.dispatch(editor.element, "jupyter-inspector:inspect");
    await flush();
    const request = target.requests[previous];
    assert.equal(request?.specification.code, "value");
    await flush();
    pane = lumine.workspace
      .paneForURI("lumine://jupyter-inspector")
      ?.getItems()
      .find((item) => item.getURI?.() === "lumine://jupyter-inspector");
    assert.ok(pane?.element.textContent.includes("docs"));
    return pane;
  }
  it("retains the shared kernel provider after its newest connection retires", async () => {
    const service = provider();
    provide("jupyter.kernel", service);
    const latest = provide("jupyter.kernel", service);
    provide("jupyter.context", context());
    const item = await run();
    const store = item.component.session.storeFor();
    latest.dispose();
    await flush();
    await run();
    assert.equal(item.component.session.storeFor(), store);
  });
  it("restores the surviving kernel provider after its replacement retires", async () => {
    provide("jupyter.kernel", provider());
    const other = makeKernel("other");
    const latest = provide("jupyter.kernel", provider(other));
    provide("jupyter.context", context());
    await run(other);
    latest.dispose();
    await flush();
    await run();
  });
  it("retains the shared renderer for the actual displayed result", async () => {
    provide("jupyter.kernel", provider());
    provide("jupyter.context", context());
    const service = output("shared:");
    provide("jupyter.output", service);
    const latest = provide("jupyter.output", service);
    await run();
    latest.dispose();
    await flush();
    assert.ok(pane.element.textContent.includes("shared:docs"));
  });
  it("restores the surviving renderer for the actual displayed result", async () => {
    provide("jupyter.kernel", provider());
    provide("jupyter.context", context());
    const first = provide("jupyter.output", output("first:"));
    const latest = provide("jupyter.output", output("second:"));
    await run();
    assert.ok(pane.element.textContent.includes("second:docs"));
    latest.dispose();
    await flush();
    assert.ok(pane.element.textContent.includes("first:docs"));
    first.dispose();
    await flush();
    assert.equal(pane.element.querySelector(".inspector-text").textContent, "docs");
  });
  it("renders through the live output provider during earlier activation cleanup", async (t) => {
    provide("jupyter.kernel", provider());
    provide("jupyter.context", context());
    provide("jupyter.output", output("live:"));
    const retiring = output("retiring:");
    const renderRetired = t.mock.method(retiring, "ansiNodes");
    const hub = lumine.packages.serviceHub;
    const publications = { registrations: new CompositeDisposable() };
    leases.push(publications.registrations);
    let textDuringCleanup;
    leases.push(
      hub.consume(
        "spec.before-inspector-output",
        "1.0.0",
        () =>
          new Disposable(() => {
            require("@lumine-code/etch").updateSync(pane.component);
            textDuringCleanup = pane.element.querySelector(".inspector-text").textContent;
          }),
      ),
    );
    hub.provideForActivation("spec.before-inspector-output", { "1.0.0": {} }, publications);
    hub.provideForActivation("jupyter.output", { "1.0.0": retiring }, publications);
    await run();
    assert.ok(pane.element.textContent.includes("retiring:docs"));
    renderRetired.mock.resetCalls();

    publications.registrations.dispose();

    assert.equal(textDuringCleanup, "live:docs");
    assert.equal(renderRetired.mock.callCount(), 0);
    await flush();
    assert.ok(pane.element.textContent.includes("live:docs"));
  });
  it("retains the real command editor's context after its newest shared connection retires", async () => {
    provide("jupyter.kernel", provider());
    const service = context();
    provide("jupyter.context", service);
    const latest = provide("jupyter.context", service);
    latest.dispose();
    await run();
  });
  it("uses the live context for an inspect command dispatched during provider cleanup", async (t) => {
    provide("jupyter.kernel", provider());
    const previous = t.mock.fn(() => "value");
    const retiring = t.mock.fn(() => "retired");
    provide("jupyter.context", { getExpressionAtCursor: previous });
    const hub = lumine.packages.serviceHub;
    const publications = { registrations: new CompositeDisposable() };
    leases.push(publications.registrations);
    let command;
    leases.push(
      hub.consume(
        "spec.before-inspector-context",
        "1.0.0",
        () =>
          new Disposable(() => {
            command = lumine.commands.dispatch(editor.element, "jupyter-inspector:inspect");
          }),
      ),
    );
    hub.provideForActivation("spec.before-inspector-context", { "1.0.0": {} }, publications);
    hub.provideForActivation(
      "jupyter.context",
      { "1.0.0": { getExpressionAtCursor: retiring } },
      publications,
    );

    publications.registrations.dispose();
    await command;

    assert.deepEqual(
      previous.mock.calls.map((call) => call.arguments),
      [[editor]],
    );
    assert.equal(retiring.mock.callCount(), 0);
    assert.deepEqual(
      kernel.requests.map(({ specification }) => specification.code),
      ["value"],
    );
  });
  it("reconciles the kernel before an inspect command enters a retiring provider's cleanup", async () => {
    provide("jupyter.kernel", provider());
    provide("jupyter.context", context());
    const retiring = makeKernel("retiring");
    const hub = lumine.packages.serviceHub;
    const publications = { registrations: new CompositeDisposable() };
    leases.push(publications.registrations);
    let command, prompt, stalePrompt;
    leases.push(
      hub.consume(
        "spec.before-inspector-kernel",
        "1.0.0",
        () =>
          new Disposable(() => {
            stalePrompt = lumine.commands.dispatch(prompt, "core:confirm");
            command = lumine.commands.dispatch(editor.element, "jupyter-inspector:inspect");
          }),
      ),
    );
    hub.provideForActivation("spec.before-inspector-kernel", { "1.0.0": {} }, publications);
    hub.provideForActivation("jupyter.kernel", { "1.0.0": provider(retiring) }, publications);
    const item = await run(retiring);
    prompt = item.element.querySelector("lumine-text-editor.inspector-expression");
    const accepted = retiring.requests.length;

    publications.registrations.dispose();
    await Promise.all([command, stalePrompt]);

    assert.deepEqual(
      kernel.requests.map(({ specification }) => specification.code),
      ["value"],
    );
    assert.equal(retiring.requests.length, accepted);
  });

  it("keeps the rebound kernel when an earlier provider callback survives an emitter snapshot", async () => {
    const events = new Emitter();
    leases.push(events);
    const changed = () => {
      const replacement = provide("jupyter.kernel", provider(makeKernel("temporary")));
      replacement.dispose();
    };
    leases.push(events.on("change", changed));
    provide("jupyter.kernel", {
      ...provider(),
      onDidChangeKernel: (callback) => events.on("change", callback),
    });
    provide("jupyter.context", context());
    const item = await run();

    events.emit("change", makeKernel("stale"));

    assert.equal(item.component.session.kernel, kernel);
  });
  it("keeps ordinary latest live providers and their actual command results", async () => {
    const first = provide("jupyter.kernel", provider(makeKernel("previous")));
    provide("jupyter.kernel", provider());
    provide("jupyter.context", context());
    provide("jupyter.output", output("live:"));
    first.dispose();
    await run();
    assert.ok(pane.element.textContent.includes("live:docs"));
  });
});
