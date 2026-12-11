/**
 * circuit-breaker.ts: Meteora's switch over the whole of DLMM Pro, read as
 * DLMM Pro 0.2.0's interface file lays it out, and what each of Bench's
 * actions needs of it as the program's tests measured it. No network:
 *   bun test --conditions=react-server app/lib/dlmm/circuit-breaker.test.ts
 */
import { readFileSync } from "node:fs";
import { address } from "@solana/kit";
import { describe, expect, test } from "bun:test";
import {
  DLMM_ACTION_GROUP,
  DLMM_ACTION_NEEDS,
  DLMM_CIRCUIT_BREAKER_SIZE,
  dlmmSwitchedOff,
  isDlmmActionSwitchedOff,
  loggedActionDisabled,
  type DlmmBenchAction,
} from "./circuit-breaker";
import {
  CIRCUIT_BREAKER_DISCRIMINATOR,
  DLMM_PRO_PROGRAM_ADDRESS,
} from "./program";
import { accountLayout } from "./test-interface";

const SYSTEM_PROGRAM = address("11111111111111111111111111111111");

/** The switch as DLMM Pro writes it: `off` as its bitmask, `changes` as its count. */
function breaker(off: bigint, changes = 1n): Uint8Array {
  const data = new Uint8Array(DLMM_CIRCUIT_BREAKER_SIZE);
  data.set(CIRCUIT_BREAKER_DISCRIMINATOR, 0);
  const view = new DataView(data.buffer);
  view.setBigUint64(8, off, true);
  view.setBigUint64(16, changes, true);
  return data;
}

const at = (data: Uint8Array) => ({ owner: DLMM_PRO_PROGRAM_ADDRESS, data });

describe("Meteora's switch, as DLMM Pro 0.2.0's interface file lays it out", () => {
  test("its size and where its bitmask lies", () => {
    const layout = accountLayout("CircuitBreaker");
    expect(layout.size).toBe(DLMM_CIRCUIT_BREAKER_SIZE);
    expect(
      layout.fields.find((field) => field.path === "disabledActions")
    ).toEqual({ path: "disabledActions", offset: 8, size: 8, kind: "u64" });
    expect(layout.fields.find((field) => field.path === "nonce")).toEqual({
      path: "nonce",
      offset: 16,
      size: 8,
      kind: "u64",
    });
  });

  test("the groups are the SDK's ActionGroup, bit for bit", () => {
    // The SDK 0.2.0-rc.0's `ActionGroup`, as its own build writes it
    // (the enum isn't in the interface file).
    expect(DLMM_ACTION_GROUP).toEqual({
      swap: 0,
      addLiquidity: 1,
      removeLiquidity: 2,
      openLimitOrder: 3,
      closeLimitOrder: 4,
      claimFee: 5,
      claimReward: 6,
      positionManagement: 7,
      rewardManagement: 8,
      createPool: 9,
      maintenance: 10,
    });
  });
});

describe("dlmmSwitchedOff", () => {
  test("until Meteora creates the switch nothing is off", () => {
    expect(dlmmSwitchedOff(null)).toBe(0n);
    // The pool authority without an account of DLMM Pro's: lamports
    // someone sent it, held by the System Program.
    expect(
      dlmmSwitchedOff({ owner: SYSTEM_PROGRAM, data: new Uint8Array(0) })
    ).toBe(0n);
  });

  test("the switch's bitmask, whatever its count of changes", () => {
    expect(dlmmSwitchedOff(at(breaker(0n)))).toBe(0n);
    expect(dlmmSwitchedOff(at(breaker(1n, 7n)))).toBe(1n);
    expect(dlmmSwitchedOff(at(breaker(0b110_0010_0000n, 2n)))).toBe(
      0b110_0010_0000n
    );
    expect(dlmmSwitchedOff(at(breaker(2n ** 64n - 1n)))).toBe(2n ** 64n - 1n);
  });

  test("an account of DLMM Pro's there that isn't the switch: what is off can't be told", () => {
    const longer = new Uint8Array(DLMM_CIRCUIT_BREAKER_SIZE + 8);
    longer.set(breaker(1n), 0);
    expect(dlmmSwitchedOff(at(longer))).toBeNull();
    expect(dlmmSwitchedOff(at(breaker(1n).subarray(0, 24)))).toBeNull();
    const other = breaker(1n);
    other[0] ^= 1;
    expect(dlmmSwitchedOff(at(other))).toBeNull();
  });

  test("a bitmask read from inside a larger buffer", () => {
    const buffer = new Uint8Array(DLMM_CIRCUIT_BREAKER_SIZE + 5);
    buffer.set(breaker(1n << 9n), 5);
    expect(dlmmSwitchedOff(at(buffer.subarray(5)))).toBe(1n << 9n);
  });
});

describe("what each of Bench's actions needs switched on", () => {
  test("as anchor/programs/bench/tests/dlmm_outsiders.rs measured it against DLMM Pro 0.2.0", () => {
    // The Rust test sends each action with one group off at a time and
    // holds DLMM Pro's refusal to exactly the groups it lists; this list is
    // read from that test, so the two can't drift apart unnoticed.
    const source = readFileSync(
      new URL(
        "../../../anchor/programs/bench/tests/dlmm_outsiders.rs",
        import.meta.url
      ),
      "utf8"
    );
    const start = source.indexOf(
      "fn meteora_s_switch_stops_exactly_what_needs_the_group_it_names"
    );
    expect(start).toBeGreaterThan(0);
    const body = source.slice(start, source.indexOf("\n}\n", start));
    const groupsOf = (action: string): number[] => {
      const at = body.indexOf(`"${action}"`);
      expect(at).toBeGreaterThan(0);
      const list = /&\[([^\]]*)\]/.exec(body.slice(at))![1]!;
      return [...list.matchAll(/"([a-z ]+)"/g)]
        .map(([, name]) => {
          const camel = name!.replace(/ ([a-z])/g, (_, c: string) =>
            c.toUpperCase()
          ) as keyof typeof DLMM_ACTION_GROUP;
          expect(DLMM_ACTION_GROUP).toHaveProperty(camel);
          return DLMM_ACTION_GROUP[camel];
        })
        .sort((a, b) => a - b);
    };
    const measured: Record<DlmmBenchAction, string> = {
      launchFirstStep: "the first step",
      launchSecondStep: "the second step",
      trade: "a buy",
      claim: "the owner's claim",
      collection: "Bench's collection",
      pull: "the pull",
    };
    for (const [action, name] of Object.entries(measured))
      expect(
        ([...DLMM_ACTION_NEEDS[action as DlmmBenchAction]] as number[]).sort(
          (a, b) => a - b
        )
      ).toEqual(groupsOf(name));
    // A sale needs what a buy does, and the second step on a pool pushed
    // below its floor what the second step does.
    expect(groupsOf("a sale")).toEqual(groupsOf("a buy"));
    expect(
      groupsOf("the second step on a pool pushed below its floor")
    ).toEqual(groupsOf("the second step"));
  });
});

describe("isDlmmActionSwitchedOff", () => {
  const actions = Object.keys(DLMM_ACTION_NEEDS) as DlmmBenchAction[];

  test("nothing off, or a switch that can't be read: every action goes ahead", () => {
    for (const action of actions) {
      expect(isDlmmActionSwitchedOff(0n, action)).toBe(false);
      expect(isDlmmActionSwitchedOff(null, action)).toBe(false);
    }
  });

  test("one group off stops exactly the actions that need it", () => {
    for (const bit of Object.values(DLMM_ACTION_GROUP))
      for (const action of actions)
        expect(isDlmmActionSwitchedOff(1n << BigInt(bit), action)).toBe(
          (DLMM_ACTION_NEEDS[action] as readonly number[]).includes(bit)
        );
  });

  test("swaps off stop trades, both launch steps but the first, and the pull; claims go on", () => {
    const off = 1n << BigInt(DLMM_ACTION_GROUP.swap);
    expect(
      actions.filter((action) => isDlmmActionSwitchedOff(off, action))
    ).toEqual(["trade", "launchSecondStep", "pull"]);
  });

  test("bits past the groups DLMM Pro names stop nothing", () => {
    for (const action of actions)
      expect(
        isDlmmActionSwitchedOff(~((1n << 11n) - 1n) & (2n ** 64n - 1n), action)
      ).toBe(false);
  });
});

describe("loggedActionDisabled", () => {
  const line = (name: string) =>
    `Program log: AnchorError occurred. Error Code: ${name}. Error Number: 6053. Error Message: refused.`;

  test("DLMM Pro's ActionDisabled by its name and its number: yes; Bench's own 6053, a name without its number, or no logs: no", () => {
    expect(
      loggedActionDisabled([
        "Program dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n invoke [2]",
        line("ActionDisabled"),
      ])
    ).toBe(true);
    expect(loggedActionDisabled([line("LaunchSettingsNotSet")])).toBe(false);
    expect(
      loggedActionDisabled([
        "Program log: AnchorError occurred. Error Code: ActionDisabled. Error Number: 6052.",
      ])
    ).toBe(false);
    expect(loggedActionDisabled([])).toBe(false);
    expect(loggedActionDisabled(null)).toBe(false);
    expect(loggedActionDisabled(undefined)).toBe(false);
  });
});
