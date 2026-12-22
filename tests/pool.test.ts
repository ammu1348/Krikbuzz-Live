import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { attachPoolErrorHandler } from "../server/src/db/pool";

// Regression test for the 2026-12-22 laptop crash: Neon dropped an
// idle pooled connection, pg emitted 'error' with no listener, and
// Node crashed the whole server. The handler must log, never throw.
describe("pool idle-client error handling", () => {
  it("logs an idle-client error instead of throwing", () => {
    const fakePool = new EventEmitter();
    const logged: string[] = [];
    attachPoolErrorHandler(fakePool, (message) => logged.push(message));

    expect(() =>
      fakePool.emit("error", new Error("read ECONNRESET"))
    ).not.toThrow();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("ECONNRESET");
  });

  it("survives repeated idle-client errors", () => {
    const fakePool = new EventEmitter();
    const logged: string[] = [];
    attachPoolErrorHandler(fakePool, (message) => logged.push(message));

    fakePool.emit("error", new Error("read ECONNRESET"));
    fakePool.emit("error", new Error("connect ETIMEDOUT"));
    expect(logged).toHaveLength(2);
  });
});
