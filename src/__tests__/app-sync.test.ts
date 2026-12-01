import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FlightyAppSync, FLIGHTY_BUNDLE_ID } from "../services/app-sync.js";

const FRONT_ASN = "ASN:0x0-0x5f25f2:";
const FRONT_INFO = `[ NULL ]  ${FRONT_ASN} (in front)
    bundleID="com.anthropic.claudefordesktop"
    bundle path=[ NULL ]`;

/** A FlightyAppSync whose commands are recorded and whose clock moves only when it sleeps. */
function fakeSync(frontInfo: string = FRONT_INFO) {
  const commands: string[][] = [];
  let clock = 0;
  const sync = new FlightyAppSync({
    run: async (file, args) => {
      commands.push([file, ...args]);
      if (file === "lsappinfo" && args[0] === "front") return FRONT_ASN;
      if (file === "lsappinfo" && args[0] === "info") return frontInfo;
      return "";
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    timeoutMs: 10_000,
    intervalMs: 1_000,
  });
  return { sync, commands, elapsed: () => clock };
}

describe("FlightyAppSync", () => {
  it("leaves the screen alone when the change is already in the local data", async () => {
    const { sync, commands } = fakeSync();
    assert.equal(await sync.awaitChange(() => true), true);
    assert.deepEqual(commands, []);
  });

  it("brings Flighty forward, waits for the change, then puts the previous app back", async () => {
    const { sync, commands } = fakeSync();
    let checks = 0;
    const done = await sync.awaitChange(() => {
      checks += 1;
      return checks >= 3;
    });
    assert.equal(done, true);
    assert.deepEqual(commands, [
      ["lsappinfo", "front"],
      ["lsappinfo", "info", "-only", "bundleid", FRONT_ASN],
      ["open", "-b", FLIGHTY_BUNDLE_ID],
      ["open", "-b", "com.anthropic.claudefordesktop"],
    ]);
  });

  it("gives up after the time limit and still puts the previous app back", async () => {
    const { sync, commands, elapsed } = fakeSync();
    assert.equal(await sync.awaitChange(() => false), false);
    assert.ok(elapsed() >= 10_000);
    assert.deepEqual(commands.at(-1), ["open", "-b", "com.anthropic.claudefordesktop"]);
  });

  it("doesn't reopen anything when Flighty was already in front", async () => {
    const { sync, commands } = fakeSync(`bundleID="${FLIGHTY_BUNDLE_ID}"`);
    let checks = 0;
    await sync.awaitChange(() => (checks += 1) >= 2);
    assert.deepEqual(
      commands.filter((command) => command[0] === "open"),
      [["open", "-b", FLIGHTY_BUNDLE_ID]]
    );
  });

  it("still waits for the change when the front app can't be read", async () => {
    const { sync, commands } = fakeSync("nothing useful");
    let checks = 0;
    assert.equal(await sync.awaitChange(() => (checks += 1) >= 2), true);
    assert.deepEqual(
      commands.filter((command) => command[0] === "open"),
      [["open", "-b", FLIGHTY_BUNDLE_ID]]
    );
  });
});
