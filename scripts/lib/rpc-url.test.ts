import { describe, expect, test } from "bun:test";
import { rpcArgumentRefusal } from "./rpc-url";

describe("an admin script's RPC URL (the second review's H-13)", () => {
  test("https anywhere, or http on this machine", () => {
    for (const url of [
      "https://api.devnet.solana.com",
      "https://mainnet.helius-rpc.com/?api-key=secret-key",
      "http://localhost:8899",
      "http://127.0.0.1:8997",
      "http://[::1]:8899",
    ])
      expect(rpcArgumentRefusal(url)).toBeNull();
  });

  test("anything else is refused, and the refusal names no URL", () => {
    for (const url of [
      "http://api.devnet.solana.com",
      "http://rpc.example.com/?api-key=secret-key",
      "http://192.168.1.20:8899",
      "ws://localhost:8900",
      "not a url",
    ]) {
      const refusal = rpcArgumentRefusal(url);
      expect(refusal).toMatch(/^the RPC URL /);
      expect(refusal).not.toContain("example.com");
      expect(refusal).not.toContain("secret-key");
      expect(refusal).not.toContain("192.168");
    }
  });
});
