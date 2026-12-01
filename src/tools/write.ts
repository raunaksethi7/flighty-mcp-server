import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { FlightyDatabase } from "../services/database.js";
import { FlightyApi, parseFlightCode } from "../services/flighty-api.js";
import type { LocalSync } from "../services/app-sync.js";

type Airline = { id: string; name: string; iata: string };

async function findFlight(
  db: FlightyDatabase,
  api: FlightyApi,
  airlineIata: string,
  flightNumber: string,
  date: string
): Promise<{
  candidates: Airline[];
  match: { airline: Airline; serverUuid: string } | null;
}> {
  const candidates = db.lookupAirlines(airlineIata);
  for (const airline of candidates) {
    const serverUuid = await api.searchFlight(
      airline.id,
      flightNumber,
      date
    );
    if (serverUuid) return { candidates, match: { airline, serverUuid } };
  }
  return { candidates, match: null };
}

type LocalSyncReport = { local_sync?: "synced" | "pending"; note: string };

/**
 * After a write the server has accepted: wait until this Mac's Flighty data, which every read tool
 * reads, shows the change. Flighty only syncs while it's in front, so `sync` brings it forward.
 * Without a sync (tests that don't pass one) there's nothing to report.
 */
async function reportLocalSync(
  sync: LocalSync | undefined,
  isDone: () => boolean
): Promise<LocalSyncReport> {
  if (!sync) return { note: "" };
  return (await sync.awaitChange(isDone))
    ? { local_sync: "synced", note: " Flighty on this Mac has synced it, so the read tools show it now." }
    : {
        local_sync: "pending",
        note:
          " Flighty on this Mac hasn't synced it yet, so the read tools won't show it until the Flighty app has been open in front for a few seconds.",
      };
}

/**
 * A removal doesn't wait for the local data: in a live test on 2026-12-01 Flighty's servers took a
 * minute or two before a removal reached what the Mac app pulls, and bringing Flighty forward in the
 * meantime didn't help. So report only whether this Mac's data still lists the flight. An
 * unreadable database counts as still listing it.
 */
function reportRemoval(db: FlightyDatabase, flightId: string): LocalSyncReport {
  let listed = true;
  try {
    listed = db.isTrackedLocally(flightId);
  } catch {
    listed = true;
  }
  return listed
    ? {
        local_sync: "pending",
        note:
          " This Mac's Flighty data, which the read tools read, still lists it: Flighty's servers take a minute or two to pass a removal on, and the Flighty app picks it up the next time it syncs, so the read tools may list it until then.",
      }
    : { local_sync: "synced", note: " This Mac's Flighty data no longer lists it either." };
}

function notFoundMessage(
  flightCode: string,
  date: string,
  candidates: Airline[]
): string {
  const airlineNames = candidates.map((candidate) => candidate.name).join(", ");
  return `No flight found for ${flightCode} on ${date} (tried ${airlineNames}). Check the flight number and date.`;
}

export function registerWriteTools(
  server: McpServer,
  db: FlightyDatabase,
  api: FlightyApi,
  sync?: LocalSync
): void {
  server.registerTool(
    "flighty_add_flight",
    {
      title: "Add Flight",
      description: `Add a flight to the user's Flighty account by flight code and date. The flight is registered with Flighty's server and syncs to all devices (phone, watch, etc.) within seconds.

The airline is detected from the flight code prefix (e.g. "DL" from "DL10"). The Flighty API provides full enrichment: gate assignments, weather, equipment, delay forecast, codeshare partners.

This tool calls the Flighty API — it requires the Flighty app to be installed and signed in.

Returns the server-side flight UUID on success.

Afterwards it brings the Flighty app on this Mac to the front until the change shows in Flighty's local data, which the read tools read, then puts back the app that was in front. local_sync says whether it did: \"synced\" means the read tools show the change now, \"pending\" means they won't until the Flighty app has been open in front for a few seconds.`,
      inputSchema: {
        flight_code: z
          .string()
          .describe(
            'Flight code, e.g. "DL10", "UA194", "BA930". The 2-character airline prefix is parsed automatically.'
          ),
        date: z
          .string()
          .describe(
            'Departure date in YYYY-MM-DD format, e.g. "2026-04-15"'
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params) => {
      try {
        const { airlineIata, flightNumber } = parseFlightCode(
          params.flight_code
        );

        const { candidates, match } = await findFlight(
          db,
          api,
          airlineIata,
          flightNumber,
          params.date
        );

        if (!match) {
          return {
            content: [
              {
                type: "text",
                text: notFoundMessage(
                  params.flight_code,
                  params.date,
                  candidates
                ),
              },
            ],
            isError: true,
          };
        }

        await api.subscribeFlight(match.serverUuid);
        const { note, ...local } = await reportLocalSync(sync, () =>
          db.isTrackedLocally(match.serverUuid)
        );

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: "added",
                  flight_code: params.flight_code,
                  date: params.date,
                  airline: match.airline.name,
                  server_flight_uuid: match.serverUuid,
                  ...local,
                  message:
                    "Flight added to your Flighty account. It will appear on all your devices within seconds." +
                    note,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Error adding flight: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "flighty_follow_flight",
    {
      title: "Follow Flight",
      description: `Follow a flight without being a passenger — use this to track someone else's flight (e.g., a family member or friend). The flight is registered with Flighty's server and syncs to all devices within seconds. It will appear in flighty_list_friend_flights results (with friend_name as null, since no Flighty friend connection is involved).

The airline is detected from the flight code prefix (e.g. "DL" from "DL10"). The Flighty API provides full enrichment: gate assignments, weather, equipment, delay forecast, codeshare partners.

This tool calls the Flighty API — it requires the Flighty app to be installed and signed in.

Returns the server-side flight UUID on success.

Afterwards it brings the Flighty app on this Mac to the front until the change shows in Flighty's local data, which the read tools read, then puts back the app that was in front. local_sync says whether it did: \"synced\" means the read tools show the change now, \"pending\" means they won't until the Flighty app has been open in front for a few seconds.`,
      inputSchema: {
        flight_code: z
          .string()
          .describe(
            'Flight code, e.g. "DL10", "UA194", "BA930". The 2-character airline prefix is parsed automatically.'
          ),
        date: z
          .string()
          .describe(
            'Departure date in YYYY-MM-DD format, e.g. "2026-04-15"'
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params) => {
      try {
        const { airlineIata, flightNumber } = parseFlightCode(
          params.flight_code
        );

        const { candidates, match } = await findFlight(
          db,
          api,
          airlineIata,
          flightNumber,
          params.date
        );

        if (!match) {
          return {
            content: [
              {
                type: "text",
                text: notFoundMessage(
                  params.flight_code,
                  params.date,
                  candidates
                ),
              },
            ],
            isError: true,
          };
        }

        await api.followFlight(match.serverUuid);
        const { note, ...local } = await reportLocalSync(sync, () =>
          db.isTrackedLocally(match.serverUuid)
        );

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: "followed",
                  flight_code: params.flight_code,
                  date: params.date,
                  airline: match.airline.name,
                  server_flight_uuid: match.serverUuid,
                  ...local,
                  message:
                    "Flight added to your Flighty tracking list. It will appear on all your devices within seconds." +
                    note,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Error following flight: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "flighty_remove_flight",
    {
      title: "Remove Flight",
      description: `Remove a flight from the user's Flighty account. The flight is deleted from the server and the deletion syncs to all devices.

Provide the flight UUID (from flighty_list_flights or flighty_add_flight results). This is the server-side UUID, not the flight number.

WARNING: This permanently removes the flight from your Flighty account across all devices. This cannot be undone — you would need to re-add the flight.

It returns straight away. Flighty's servers take a minute or two before a removal reaches the Flighty app on this Mac, whose local data the read tools read, and the app picks it up the next time it syncs. local_sync says where that stands: \"synced\" means the read tools no longer list the flight, \"pending\" means they may list it until then.`,
      inputSchema: {
        flight_id: z
          .string()
          .describe("The flight UUID to remove (from list_flights results)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params) => {
      try {
        await api.deleteFlight(params.flight_id);
        const { note, ...local } = reportRemoval(db, params.flight_id);

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: "removed",
                  flight_id: params.flight_id,
                  ...local,
                  message:
                    "Flight removed from your Flighty account and your other devices." +
                    note,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Error removing flight: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
