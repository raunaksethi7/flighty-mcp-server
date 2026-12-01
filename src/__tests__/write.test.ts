import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerWriteTools } from "../tools/write.js";
import { parseFlightCode } from "../services/flighty-api.js";
import type { FlightyDatabase } from "../services/database.js";
import type { FlightyApi } from "../services/flighty-api.js";
import type { LocalSync } from "../services/app-sync.js";

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
};
type ToolHandler = (params: Record<string, string>) => Promise<ToolResult>;

function captureTools(
  db: Partial<FlightyDatabase>,
  api: Partial<FlightyApi>,
  sync?: LocalSync
): Map<string, ToolHandler> {
  const tools = new Map<string, ToolHandler>();
  const mockServer = {
    registerTool(_name: string, _schema: unknown, handler: ToolHandler) {
      tools.set(_name, handler);
    },
  } as unknown as McpServer;
  registerWriteTools(mockServer, db as FlightyDatabase, api as FlightyApi, sync);
  return tools;
}

/** A LocalSync that checks the change once, as if Flighty had already synced (or never would). */
function checkOnce(): LocalSync & { calls: number } {
  const sync = {
    calls: 0,
    async awaitChange(isDone: () => boolean) {
      sync.calls += 1;
      return isDone();
    },
  };
  return sync;
}

const UNITED = { id: "airline-uuid", name: "United Airlines", iata: "UA" };

describe("parseFlightCode", () => {
  it("parses standard two-letter IATA prefix", () => {
    assert.deepEqual(parseFlightCode("UA194"), {
      airlineIata: "UA",
      flightNumber: "194",
    });
  });

  it("parses lowercase input", () => {
    assert.deepEqual(parseFlightCode("ba930"), {
      airlineIata: "BA",
      flightNumber: "930",
    });
  });

  it("strips spaces", () => {
    assert.deepEqual(parseFlightCode("DL 10"), {
      airlineIata: "DL",
      flightNumber: "10",
    });
  });

  it("strips hyphens", () => {
    assert.deepEqual(parseFlightCode("UA-194"), {
      airlineIata: "UA",
      flightNumber: "194",
    });
  });

  it("throws on invalid code", () => {
    assert.throws(
      () => parseFlightCode("INVALID"),
      /Invalid flight code/
    );
  });

  it("throws on number-only code", () => {
    assert.throws(
      () => parseFlightCode("194"),
      /Invalid flight code/
    );
  });
});

describe("flighty_follow_flight", () => {
  it("follows a flight successfully", async () => {
    const mockDb = {
      lookupAirlines: () => [{
        id: "airline-uuid",
        name: "United Airlines",
        iata: "UA",
      }],
    };
    const followFlight = mock.fn(async () => {});
    const mockApi = {
      searchFlight: async () => "flight-server-uuid",
      followFlight,
    };

    const tools = captureTools(mockDb, mockApi);
    const handler = tools.get("flighty_follow_flight")!;
    const result = await handler({ flight_code: "UA194", date: "2026-06-15" });

    assert.equal(result.isError, undefined);
    const body = JSON.parse(result.content[0].text);
    assert.equal(body.status, "followed");
    assert.equal(body.server_flight_uuid, "flight-server-uuid");
    assert.equal(body.airline, "United Airlines");
    assert.equal(body.flight_code, "UA194");
    assert.equal(followFlight.mock.calls.length, 1);
    assert.equal(followFlight.mock.calls[0].arguments[0], "flight-server-uuid");
  });

  it("returns error when flight not found", async () => {
    const mockDb = {
      lookupAirlines: () => [{
        id: "airline-uuid",
        name: "United Airlines",
        iata: "UA",
      }],
    };
    const followFlight = mock.fn(async () => {});
    const mockApi = {
      searchFlight: async () => null,
      followFlight,
    };

    const tools = captureTools(mockDb, mockApi);
    const handler = tools.get("flighty_follow_flight")!;
    const result = await handler({ flight_code: "UA999", date: "2026-06-15" });

    assert.equal(result.isError, true);
    assert.ok(result.content[0].text.includes("No flight found"));
    assert.equal(followFlight.mock.calls.length, 0);
  });

  it("returns error on invalid flight code", async () => {
    const mockDb = { lookupAirlines: mock.fn() };
    const mockApi = { searchFlight: mock.fn(), followFlight: mock.fn() };

    const tools = captureTools(mockDb, mockApi);
    const handler = tools.get("flighty_follow_flight")!;
    const result = await handler({ flight_code: "INVALID", date: "2026-06-15" });

    assert.equal(result.isError, true);
    assert.ok(result.content[0].text.includes("Error following flight"));
  });

  it("returns error when API throws", async () => {
    const mockDb = {
      lookupAirlines: () => [{
        id: "airline-uuid",
        name: "United Airlines",
        iata: "UA",
      }],
    };
    const mockApi = {
      searchFlight: async () => "flight-uuid",
      followFlight: async () => {
        throw new Error("Network error");
      },
    };

    const tools = captureTools(mockDb, mockApi);
    const handler = tools.get("flighty_follow_flight")!;
    const result = await handler({ flight_code: "UA194", date: "2026-06-15" });

    assert.equal(result.isError, true);
    assert.ok(result.content[0].text.includes("Network error"));
  });

  it("tries each airline that shares an IATA code", async () => {
    const mockDb = {
      lookupAirlines: () => [
        { id: "first-airline", name: "First Airline", iata: "ZZ" },
        { id: "second-airline", name: "Second Airline", iata: "ZZ" },
      ],
    };
    const searchFlight = mock.fn(async (airlineId: string) =>
      airlineId === "second-airline" ? "flight-server-uuid" : null
    );
    const followFlight = mock.fn(async () => {});

    const tools = captureTools(mockDb, { searchFlight, followFlight });
    const result = await tools.get("flighty_follow_flight")!({
      flight_code: "ZZ42",
      date: "2026-06-15",
    });

    assert.equal(result.isError, undefined);
    assert.equal(searchFlight.mock.calls.length, 2);
    assert.equal(searchFlight.mock.calls[0].arguments[0], "first-airline");
    assert.equal(searchFlight.mock.calls[1].arguments[0], "second-airline");
    assert.equal(followFlight.mock.calls.length, 1);
    assert.equal(JSON.parse(result.content[0].text).airline, "Second Airline");
  });
});

describe("flighty_add_flight", () => {
  it("adds a flight successfully", async () => {
    const mockDb = {
      lookupAirlines: () => [{
        id: "airline-uuid",
        name: "Delta Air Lines",
        iata: "DL",
      }],
    };
    const subscribeFlight = mock.fn(async () => {});
    const mockApi = {
      searchFlight: async () => "flight-uuid-123",
      subscribeFlight,
    };

    const tools = captureTools(mockDb, mockApi);
    const handler = tools.get("flighty_add_flight")!;
    const result = await handler({ flight_code: "DL10", date: "2026-07-01" });

    assert.equal(result.isError, undefined);
    const body = JSON.parse(result.content[0].text);
    assert.equal(body.status, "added");
    assert.equal(body.server_flight_uuid, "flight-uuid-123");
    assert.equal(body.airline, "Delta Air Lines");
    assert.equal(subscribeFlight.mock.calls.length, 1);
    assert.equal(
      subscribeFlight.mock.calls[0].arguments[0],
      "flight-uuid-123"
    );
  });

  it("returns error when flight not found", async () => {
    const mockDb = {
      lookupAirlines: () => [{
        id: "airline-uuid",
        name: "Delta Air Lines",
        iata: "DL",
      }],
    };
    const subscribeFlight = mock.fn(async () => {});
    const mockApi = {
      searchFlight: async () => null,
      subscribeFlight,
    };

    const tools = captureTools(mockDb, mockApi);
    const handler = tools.get("flighty_add_flight")!;
    const result = await handler({ flight_code: "DL999", date: "2026-07-01" });

    assert.equal(result.isError, true);
    assert.ok(result.content[0].text.includes("No flight found"));
    assert.equal(subscribeFlight.mock.calls.length, 0);
  });

  it("tries each airline that shares an IATA code", async () => {
    const mockDb = {
      lookupAirlines: () => [
        { id: "first-airline", name: "First Airline", iata: "ZZ" },
        { id: "second-airline", name: "Second Airline", iata: "ZZ" },
      ],
    };
    const searchFlight = mock.fn(async (airlineId: string) =>
      airlineId === "second-airline" ? "flight-uuid-123" : null
    );
    const subscribeFlight = mock.fn(async () => {});

    const tools = captureTools(mockDb, { searchFlight, subscribeFlight });
    const result = await tools.get("flighty_add_flight")!({
      flight_code: "ZZ42",
      date: "2026-07-01",
    });

    assert.equal(result.isError, undefined);
    assert.equal(searchFlight.mock.calls.length, 2);
    assert.equal(searchFlight.mock.calls[0].arguments[0], "first-airline");
    assert.equal(searchFlight.mock.calls[1].arguments[0], "second-airline");
    assert.equal(subscribeFlight.mock.calls.length, 1);
    assert.equal(JSON.parse(result.content[0].text).airline, "Second Airline");
  });
});

describe("local sync after a write", () => {
  // Flighty's Mac app only pulls server changes while it's in front, and every read tool reads its
  // local data. So each write waits until that data shows the change, and says whether it does.
  it("reports a followed flight as synced once this Mac's Flighty data lists it", async () => {
    const isTrackedLocally = mock.fn((id: string) => id === "flight-server-uuid");
    const sync = checkOnce();
    const tools = captureTools(
      { lookupAirlines: () => [UNITED], isTrackedLocally },
      { searchFlight: async () => "flight-server-uuid", followFlight: async () => {} },
      sync
    );
    const body = JSON.parse(
      (await tools.get("flighty_follow_flight")!({ flight_code: "UA194", date: "2026-06-15" })).content[0].text
    );
    assert.equal(sync.calls, 1);
    assert.equal(isTrackedLocally.mock.calls[0].arguments[0], "flight-server-uuid");
    assert.equal(body.local_sync, "synced");
  });

  it("reports an added flight as pending when Flighty hasn't synced it, without failing", async () => {
    const tools = captureTools(
      { lookupAirlines: () => [UNITED], isTrackedLocally: () => false },
      { searchFlight: async () => "flight-server-uuid", subscribeFlight: async () => {} },
      checkOnce()
    );
    const result = await tools.get("flighty_add_flight")!({ flight_code: "UA194", date: "2026-06-15" });
    const body = JSON.parse(result.content[0].text);
    assert.equal(result.isError, undefined);
    assert.equal(body.status, "added");
    assert.equal(body.local_sync, "pending");
    assert.match(body.message, /Flighty on this Mac/);
  });

  it("returns a removal straight away, without bringing Flighty forward", async () => {
    // Live test 2026-12-01: Flighty's servers take a minute or two before a removal reaches what the
    // Mac app pulls, so no wait helps. The removal reports whether the local data still lists it.
    const sync = checkOnce();
    const gone = captureTools({ isTrackedLocally: () => false }, { deleteFlight: async () => {} }, sync);
    const still = captureTools({ isTrackedLocally: () => true }, { deleteFlight: async () => {} }, sync);
    const unreadable = captureTools(
      { isTrackedLocally: () => { throw new Error("unable to open database file"); } },
      { deleteFlight: async () => {} },
      sync
    );
    const removed = JSON.parse((await gone.get("flighty_remove_flight")!({ flight_id: "f" })).content[0].text);
    const lingering = JSON.parse((await still.get("flighty_remove_flight")!({ flight_id: "f" })).content[0].text);
    const unknown = await unreadable.get("flighty_remove_flight")!({ flight_id: "f" });
    assert.equal(sync.calls, 0);
    assert.equal(removed.local_sync, "synced");
    assert.equal(lingering.local_sync, "pending");
    assert.match(lingering.message, /minute or two/);
    assert.equal(unknown.isError, undefined);
    assert.equal(JSON.parse(unknown.content[0].text).local_sync, "pending");
  });

  it("doesn't wait on the local data when the server refused the write", async () => {
    const sync = checkOnce();
    const tools = captureTools(
      { isTrackedLocally: () => true },
      { deleteFlight: async () => { throw new Error("401"); } },
      sync
    );
    const result = await tools.get("flighty_remove_flight")!({ flight_id: "f" });
    assert.equal(result.isError, true);
    assert.equal(sync.calls, 0);
  });
});
