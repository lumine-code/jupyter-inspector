const { Disposable, Emitter, ServiceSelection } = require("lumine");

const emitter = new Emitter();
let selection = new ServiceSelection();
let announced = null;

function get() {
  return selection.current ?? null;
}

function notify() {
  const current = get();
  // A delivery can become non-live before its cleanup reaches the Inspector.
  // Compare with the last announced renderer so the existing result repaints.
  if (current === announced) return;
  announced = current;
  emitter.emit("did-change");
}

module.exports = {
  consume(service, delivery) {
    const owner = selection;
    const edge = owner.add(service, delivery);
    try {
      notify();
    } catch (error) {
      edge.dispose();
      if (selection === owner) announced = get();
      throw error;
    }
    return new Disposable(() => {
      edge.dispose();
      if (selection === owner) notify();
    });
  },

  clear() {
    selection.dispose();
    selection = new ServiceSelection();
    notify();
  },

  get,

  /**
   * Invoke the callback when the service arrives or goes away.
   * @param {Function} callback
   * @returns {Disposable}
   */
  onDidChange(callback) {
    return emitter.on("did-change", callback);
  },
};
