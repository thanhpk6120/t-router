import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleSystemoneCore } from "../../open-sse/handlers/systemoneCore.js";
import * as proxyFetchMod from "../../open-sse/utils/proxyFetch.js";
import { buildCredentialProxyOptions } from "../../open-sse/utils/proxyOptions.js";

const servers = [];
const listen = (server) => new Promise((resolve) => {
  server.listen(0, "127.0.0.1", () => resolve(server.address().port));
});

afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

describe("System One proxy routing", () => {
  it("builds proxy options from resolved credentials", () => {
    const options = buildCredentialProxyOptions({
      providerId: "opencode",
      proxyRotateStatuses: [403, 502],
      providerSpecificData: {
        connectionProxyEnabled: true,
        connectionProxyUrl: "http://user:pass@proxy.local:8080",
        connectionProxyPoolId: "pool-1",
        strictProxy: true,
        directActive: false,
        proxyIntended: true,
        proxyPool: { id: "pool-1" },
      },
    }, "opencode");
    expect(options).toMatchObject({
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://user:pass@proxy.local:8080",
      proxyPoolId: "pool-1",
      strictProxy: true,
      directActive: false,
      proxyIntended: true,
      proxyPool: { id: "pool-1" },
      proxyRotateStatuses: [403, 502],
      providerId: "opencode",
    });
  });

  it("routes the upstream call through the configured connection proxy", async () => {
    const originHits = [];
    const proxyHits = [];
    const origin = http.createServer((req, res) => {
      originHits.push(req.url);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ answers: { route: "ok" } }));
    });
    const proxy = http.createServer((req, res) => {
      proxyHits.push(req.url);
      const target = new URL(req.url);
      const fwd = http.request({
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: req.headers,
      }, (upstream) => {
        res.writeHead(upstream.statusCode, upstream.headers);
        upstream.pipe(res);
      });
      req.pipe(fwd);
    });
    proxy.on("connect", (req, clientSocket, head) => {
      proxyHits.push(`CONNECT ${req.url}`);
      const [host, port] = req.url.split(":");
      const upstream = net.connect(Number(port), host, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
    });
    servers.push(origin, proxy);
    const originPort = await listen(origin);
    const proxyPort = await listen(proxy);

    const result = await handleSystemoneCore({
      body: { state: "s", questions: { route: { type: "choice" } } },
      modelInfo: { provider: "opencode", model: "jev-1.13-free" },
      credentials: {
        apiKey: "public",
        accessToken: "public",
        connectionName: "Public",
        providerId: "opencode",
        providerSpecificData: {
          baseUrl: `http://127.0.0.1:${originPort}`,
          connectionProxyEnabled: true,
          connectionProxyUrl: `http://127.0.0.1:${proxyPort}`,
          connectionProxyPoolId: "pool-1",
          proxyIntended: true,
          directActive: false,
        },
      },
      log: {},
    });

    expect(result.success).toBe(true);
    expect(proxyHits.length).toBeGreaterThan(0);
    expect(originHits).toEqual(["/"]);
    expect(await result.response.json()).toEqual({ answers: { route: "ok" } });
  });

  it("passes cooldownScope 'systemone' to proxyAwareFetch", async () => {
    const spy = vi.spyOn(proxyFetchMod, "proxyAwareFetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ answers: { route: "ok" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    try {
      const result = await handleSystemoneCore({
        body: { state: "s", questions: { route: { type: "choice" } } },
        modelInfo: { provider: "opencode", model: "jev-1.13-free" },
        credentials: {
          apiKey: "public",
          accessToken: "public",
          connectionName: "Public",
          providerId: "opencode",
          providerSpecificData: {
            baseUrl: "http://127.0.0.1:19999",
            connectionProxyEnabled: true,
            connectionProxyUrl: "http://127.0.0.1:18888",
            proxyIntended: true,
            directActive: false,
          },
        },
        log: {},
      });
      expect(result.success).toBe(true);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][2]).toMatchObject({ cooldownScope: "systemone" });
    } finally {
      spy.mockRestore();
    }
  });
});
