// LAN discovery beacon.
//
// A kiosk that cannot reach its configured server address scans the LAN and
// adopts whatever answers (see adoptDiscoveredServer in the kiosk's config.js).
// The address it finds comes from these replies, so THIS process has to send
// them - not the desktop app.
//
// That distinction matters. On a server PC where someone launched the Kiosk
// window, the beacon used to be started by the Electron app, which meant
// discovery only worked while that window was open. Start the API headless
// (as a scheduled task, or on a machine with no kiosk install at all) and no
// beacon existed, so every student PC fell back to "cannot connect".
//
// The protocol is deliberately identical to the one in the kiosk so the two
// cannot drift:
//   client -> broadcast : { magic, replyPort }
//   server -> unicast   : { magic, port }
//
// A bind failure is not fatal. Discovery is a convenience; the API works
// whether or not the port is available, and an operator can always type the
// address by hand.

import dgram from "node:dgram";
import { logger } from "./logger";

const DISCOVERY_PORT = 41234;
const DISCOVERY_MAGIC = "AETHER_LMS_KIOSK_SERVER_V1";

export interface DiscoveryBeacon {
  stop(): void;
}

export function startDiscoveryBeacon(httpPort: number): DiscoveryBeacon | null {
  let socket: dgram.Socket;
  try {
    socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  } catch (err) {
    logger.warn({ err }, "Could not create the discovery socket — kiosks will need the address typed in");
    return null;
  }

  socket.on("message", (msg, rinfo) => {
    let data: { magic?: string; replyPort?: number };
    try {
      data = JSON.parse(msg.toString("utf8"));
    } catch {
      return; // unrelated UDP traffic
    }
    if (data.magic !== DISCOVERY_MAGIC || !data.replyPort) return;

    const reply = Buffer.from(JSON.stringify({ magic: DISCOVERY_MAGIC, port: httpPort }));
    try {
      socket.send(reply, 0, reply.length, data.replyPort, rinfo.address, () => {});
    } catch {
      // The client vanished between probe and reply. Nothing to do.
    }
  });

  socket.on("error", (err) => {
    logger.warn({ err }, "Discovery socket error — closing it, the API is unaffected");
    try {
      socket.close();
    } catch {
      // already closed
    }
  });

  try {
    socket.bind(DISCOVERY_PORT, () => {
      try {
        socket.setBroadcast(true);
      } catch {
        // Some interfaces refuse this; the socket still receives unicast.
      }
      logger.info({ port: DISCOVERY_PORT, httpPort }, "LAN discovery beacon listening");
    });
  } catch (err) {
    logger.warn({ err }, "Could not bind the discovery port — kiosks will need the address typed in");
    return null;
  }

  return {
    stop() {
      try {
        socket.close();
      } catch {
        // already closed
      }
    },
  };
}
