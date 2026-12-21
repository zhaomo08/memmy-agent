/*
 * Copyright (C) 2025 saymeevetime.cn
 *
 * @author Chester
 * @date 2026-12-21
 * @description Verify raw Memory API log read access requires local or admin credentials.
 */
import { get, type Server } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { createMemoryHttpServer, type MemoryHttpAuthOptions } from "../src/server/http.js";
import type { MemoryService } from "../src/service/memory-service.js";

const marker = "synthetic-private-log";
const apiLogs = vi.fn(() => ({ logs: [{ inputJson: marker, outputJson: marker }] }));
const ns = { source: "test", profileId: "test", projectId: "one-project" };
const auth: MemoryHttpAuthOptions = {
  localServiceToken: "local",
  cloudAccessTokens: { cloud: ns },
  scopedApiKeys: Object.fromEntries(
    ["memory:read", "memory:write", "panel:read", "panel:*", "admin:read", "admin:write", "admin:*", "*"]
      .map((scope) => [scope, { namespace: ns, scopes: [scope] }])
  )
};

let server: Server;

async function start(options: MemoryHttpAuthOptions) {
  const service = {
    apiLogs,
    setAppBudgetReconcileListener() {},
    setCapturePendingListener() {},
    setPersistRecoveredListener() {}
  };
  server = createMemoryHttpServer({
    auth: options,
    service: service as unknown as MemoryService,
    workerStartupFallbackMs: 600_000
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("missing test port");
  return (headers: Record<string, string> = {}, path = "/api/v1/memory/logs") =>
    new Promise<{ status: number; exposed: boolean }>((resolve, reject) => {
      get({ hostname: "127.0.0.1", port: addr.port, path, headers }, (res) => {
        let body = "";
        res.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({
          status: res.statusCode ?? 0,
          exposed: body.includes(marker)
        }));
        res.on("error", reject);
      }).on("error", reject);
    });
}

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
  apiLogs.mockClear();
});

it("blocks anonymous requests from reading device-wide raw logs", async () => {
  const read = await start({ allowAnonymous: true });
  expect(await read()).toEqual({ status: 403, exposed: false });
  expect(apiLogs).not.toHaveBeenCalled();
});

it("allows only local and admin credentials to read device-wide raw logs", async () => {
  const read = await start(auth);
  for (const token of ["wrong", "cloud", "memory:read", "memory:write", "panel:read", "panel:*"]) {
    expect(await read({ authorization: "Bearer " + token })).toEqual({
      status: token === "wrong" ? 401 : 403,
      exposed: false
    });
  }
  expect(apiLogs).not.toHaveBeenCalled();
  for (const token of ["local", "admin:read", "admin:write", "admin:*", "*"]) {
    expect(await read({ authorization: "Bearer " + token })).toEqual({
      status: 200,
      exposed: true
    });
  }
});
