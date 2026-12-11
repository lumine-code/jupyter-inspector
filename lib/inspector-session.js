const { CompositeDisposable, Emitter } = require("lumine");
const { InspectorStore } = require("./inspector-store");

/**
 * What the panel sees: the active kernel, and one inspection store per kernel.
 *
 * The same lifecycle as jupyter-variables' session: this package only ever
 * holds the wrappers `jupyter.kernel` hands over, keeps a store per wrapper so
 * each kernel remembers its last inspection, and drops an entry when its
 * kernel goes.
 */
class InspectorSession {
  #binding = { subscriptions: new CompositeDisposable(), isLive: () => true };
  #kernel = null;

  constructor() {
    this.emitter = new Emitter();
    this.provider = null;
    this.stores = new Map();
  }

  get kernel() {
    return this.destroyed || !this.#binding.isLive() ? null : this.#kernel;
  }

  /**
   * Invoke the callback whenever the active kernel changes, including to null.
   * @param {Function} callback
   * @returns {Disposable}
   */
  onDidChangeCurrentKernel(callback) {
    return this.emitter.on("did-change-kernel", callback);
  }

  captureProvider(provider) {
    const binding = this.#binding;
    return () =>
      !this.destroyed &&
      this.#binding === binding &&
      this.provider === provider &&
      binding.isLive();
  }

  setProvider(provider, isLive = () => true) {
    if (provider === this.provider || this.destroyed) return;
    const previous = this.#binding;
    const subscriptions = new CompositeDisposable();
    this.#binding = { subscriptions, isLive };
    this.provider = provider;
    this.#kernel = null;
    const current = this.captureProvider(provider);
    this.clear();
    previous.subscriptions.dispose();
    const subscribe = (observe) => {
      if (!current()) return;
      const registration = observe();
      // Registering can synchronously rebind the session. The retired group
      // cannot take ownership of the registration returned afterward.
      if (current()) subscriptions.add(registration);
      else registration.dispose();
    };
    if (provider) {
      subscribe(() =>
        provider.onDidChangeKernel((kernel) => {
          if (current()) this.setKernel(kernel);
        }),
      );
      subscribe(() =>
        provider.onDidRemoveKernel((kernel) => {
          if (current()) this.forget(kernel);
        }),
      );
    }
    if (!current()) return;
    const kernel = provider?.getActiveKernel() ?? null;
    if (!current()) return;
    this.#kernel = kernel;
    this.emitter.emit("did-change-kernel", kernel);
  }

  setKernel(kernel) {
    if (kernel === this.#kernel) {
      return;
    }
    this.#kernel = kernel || null;
    this.emitter.emit("did-change-kernel", this.#kernel);
  }

  /**
   * The inspection store for a kernel, made on first ask.
   * @param {JupyterKernel} [kernel] - Defaults to the active one
   * @returns {InspectorStore|null}
   */
  storeFor(kernel = this.kernel) {
    const current = this.captureProvider(this.provider);
    if (!kernel || !current()) return null;
    let store = this.stores.get(kernel);
    if (!store) {
      store = new InspectorStore(kernel, current);
      if (!current()) {
        store.destroy();
        return null;
      }
      this.stores.set(kernel, store);
    }
    return store;
  }

  forget(kernel) {
    this.stores.get(kernel)?.destroy();
    this.stores.delete(kernel);
    if (this.#kernel === kernel) {
      this.setKernel(null);
    }
  }

  clear() {
    const stores = [...this.stores.values()];
    this.stores.clear();
    for (const store of stores) store.destroy();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.#binding.subscriptions.dispose();
    this.clear();
    this.provider = null;
    this.setKernel(null);
    this.emitter.dispose();
  }
}

module.exports = InspectorSession;
