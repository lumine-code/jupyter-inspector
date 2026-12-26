const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { InspectorStore } = require("../../lib/inspector-store");
const { recordRequest, generationKernel, settle } = require("../helpers/request-fixture");
function kernel() {
  return generationKernel({
    language: "python",
    requests: [],
    executed: [],
    inspectReply: () => new Promise(() => {}),
    request(specification) {
      return recordRequest(this, specification);
    },
  });
}

function queuedKernel() {
  const source = kernel();
  source.temporary = false;
  source.cleaned = [];
  source.request = (specification) => {
    const request = recordRequest(source, specification);
    const timer =
      specification.timeoutMs > 0
        ? setTimeout(() => request.finish({ status: "timeout" }), specification.timeoutMs)
        : null;
    const generation = source.onDidChangeGeneration(() => {
      request.dispose();
      source.temporary = false;
    });
    void request.done.finally(() => {
      clearTimeout(timer);
      generation.dispose();
    });
    return request;
  };
  source.finishAcceptedEvaluation = () => {
    const request = source.requests[0];
    if (request.generation !== source.generation) return;
    // Cancelling the UI observation does not cancel code already sent.
    source.temporary = true;
    request.finish();
  };
  source.runQueuedCleanup = () => {
    const cleanup = source.requests[1];
    if (cleanup.disposed || cleanup.generation !== source.generation) return;
    source.cleaned.push(cleanup.code);
    source.temporary = false;
    cleanup.finish();
  };
  return source;
}
describe("owned inspection requests", () => {
  it("disposes the old inspection when a new expression supersedes it", async () => {
    const source = kernel();
    const store = new InspectorStore(source);
    store.loadExpression("previous");
    store.loadExpression("current");
    assert.equal(source.requests[0].disposed, true);
    source.requests[1].finish({
      data: { found: true, data: { "text/plain": "current documentation" } },
    });
    await settle();
    assert.equal(store.text, "current documentation");
    store.destroy();
  });
  it("reports transport unavailability separately from missing documentation", async () => {
    const source = kernel();
    const store = new InspectorStore(source);
    store.loadExpression("value");
    source.requests[0].finish({
      status: "unavailable",
      error: { evalue: "Transport unavailable" },
    });
    await settle();
    assert.equal(store.error, "Transport unavailable");
    assert.equal(store.loading, false);
    store.destroy();
  });
  it("does not send a temporary cleanup into the replacement kernel generation", async () => {
    const source = kernel();
    const store = new InspectorStore(source);
    store.loadExpression("make()");
    source.advanceGeneration();
    await settle();
    assert.equal(source.requests[0].disposed, true);
    assert.equal(source.executed.length, 1);
    assert.equal(store.text, null);
    assert.equal(store.loading, false);
    store.destroy();
  });

  it("keeps cleanup queued after a closed panel's accepted evaluation outlives ten seconds", async (t) => {
    const clock = t.mock.timers;
    clock.enable({ apis: ["setTimeout"] });
    const source = queuedKernel();
    const store = new InspectorStore(source);
    store.loadExpression("slow_large_result()");
    store.destroy();
    await settle();
    const cleanup = source.requests[1];
    let settled = false;
    cleanup.done.then(() => {
      settled = true;
    });
    clock.tick(15000);
    await settle();
    assert.equal(settled, false);
    assert.equal(cleanup.specification.collectOutputs, false);
    source.finishAcceptedEvaluation();
    assert.equal(source.temporary, true);
    source.runQueuedCleanup();
    await settle();
    assert.equal(source.temporary, false);
    assert.equal(source.cleaned.length, 1);
    assert.match(source.cleaned[0], /^globals\(\)\.pop\("__jupyter_inspector_result_/);
    assert.equal((await cleanup.done).status, "ok");
  });

  it("retires a queued cleanup with its original Session instead of clearing a replacement namespace", async (t) => {
    const clock = t.mock.timers;
    clock.enable({ apis: ["setTimeout"] });
    const source = queuedKernel();
    const store = new InspectorStore(source);
    store.loadExpression("slow_large_result()");
    store.destroy();
    await settle();
    const cleanup = source.requests[1];
    source.advanceGeneration();
    await settle();
    assert.equal(cleanup.disposed, true);
    source.temporary = true; // A value belonging to the replacement namespace.
    clock.tick(15000);
    source.finishAcceptedEvaluation();
    source.runQueuedCleanup();
    assert.equal(source.temporary, true);
    assert.deepEqual(source.cleaned, []);
    assert.equal(source.requests.length, 2);
  });
});
