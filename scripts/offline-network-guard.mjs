// Node --import hook for offline regression runs. Loopback fixture servers are
// permitted; every real external socket/fetch fails and is counted.
import net from "node:net";

let attempts = 0;
function blocked() {
  attempts++;
  throw new Error("OFFLINE: external network calls are forbidden");
}
const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === "object" && first ? first.host || first.hostname : args[1];
  if (!["127.0.0.1", "::1", "localhost"].includes(host)) blocked();
  return originalConnect.apply(this, args);
};
globalThis.fetch = async () => blocked();
process.once("exit", () => {
  console.log(`OFFLINE_EXTERNAL_NETWORK_ATTEMPTS=${attempts}`);
  if (attempts && !process.exitCode) process.exitCode = 1;
});
