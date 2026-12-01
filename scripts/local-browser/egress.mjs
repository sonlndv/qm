import { Server } from "proxy-chain";
import { createInterface } from "node:readline/promises";

const lines = createInterface({ input: process.stdin });
const proxy = new URL(process.argv[3]);
if (!["http:", "https:"].includes(proxy.protocol)) throw new Error("QM egress HTTP proxy required");
const grant = JSON.parse((await lines[Symbol.asyncIterator]().next()).value);
proxy.username = "x";
proxy.password = grant.token;
class UnixProxy extends Server {
  onConnection(socket) {
    this.registerConnection(socket);
    socket.on("error", () => socket.destroy());
  }
}
const server = new UnixProxy({ prepareRequestFunction: () => ({ upstreamProxyUrl: proxy.href }) });
server.server.listen(process.argv[2]);
setTimeout(() => process.exit(0), Math.max(1, grant.expires - Date.now()));
