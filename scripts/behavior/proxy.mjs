/** The sessions' only way out: tunnels to the hosts in ALLOW, and logs every host it refuses. */
import http from "node:http";
import net from "node:net";

const allow = new Set((process.env.ALLOW ?? "").split(",").filter(Boolean));
const server = http.createServer((req, res) => {
  console.log(`refused ${req.headers.host}`);
  res.writeHead(403).end();
});
server.on("connect", (req, client, head) => {
  client.on("error", () => {});
  const [host, port] = (req.url ?? "").split(":");
  if (!allow.has(host) || port !== "443") {
    console.log(`refused ${req.url}`);
    client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }
  const upstream = net.connect(443, host, () => {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    upstream.write(head);
    upstream.pipe(client).pipe(upstream);
  });
  upstream.on("error", () => client.destroy());
  client.on("close", () => upstream.destroy());
});
server.listen(8888, () => console.log("ready"));
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => process.exit(0));
