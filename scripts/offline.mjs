// Preload only in test/fixture processes. Fail the run even if a task catches the error.
import { registerHooks } from "node:module";
import { Socket } from "node:net";

function blocked() {
  process.exitCode = 1;
  throw new Error("Offline verification: unexpected network call. Mock the transport.");
}

globalThis.fetch = blocked;
Socket.prototype.connect = blocked;

// Servopa's native HTTP client bypasses Node sockets.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== "wreq-js") return next(specifier, context);
    const stub = `export const createSession = ${blocked};
      export const getProfiles = createSession, getOperatingSystems = createSession;`;
    return { url: "data:text/javascript," + encodeURIComponent(stub), shortCircuit: true };
  },
});
