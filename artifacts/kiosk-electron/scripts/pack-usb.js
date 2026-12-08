"use strict";
// Sorts the built installers into two folders that map to the two real jobs,
// and refuses to copy anything that looks wrong.
//
//   node scripts/pack-usb.js
//
// Output (git-ignored), ready to drag onto a USB stick:
//
//   usb-out/1-NEW-LIBRARY-SERVER/    the standalone server, with the database
//                                    inside it. One PC, the new library.
//   usb-out/2-EXISTING-SERVER-PCS/   the kiosk client for every student PC,
//                                    including the ones in the existing lab.
//
// Why a script instead of dragging files: the release folder also holds
// win-unpacked/, builder configs and blockmaps, and it accumulates output from
// previous builds with the same version number. Picking by eye is how the
// wrong .exe ends up on a school PC.

const fs = require("node:fs");
const path = require("node:path");

const APP = path.resolve(__dirname, "..");
const RELEASE = path.join(APP, "release");
const OUT = path.join(APP, "usb-out");

// A student installer is Electron + the app shell: roughly 80-100 MB.
// If it comes out near the server's size, the database got packed into it by
// mistake - which is exactly what happened once, because extraResources in
// package.json is static and applied to every build.
const STUDENT_MAX_MB = 115;

function human(bytes) {
  return (bytes / 1048576).toFixed(1) + " MB";
}

function newestMatching(dir, test) {
  if (!fs.existsSync(dir)) return null;
  const hits = fs
    .readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith(".exe") && !f.startsWith("__"))
    .filter(test)
    .map((f) => {
      const full = path.join(dir, f);
      return { name: f, path: full, size: fs.statSync(full).size, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
  return hits[0] || null;
}

function fail(msg) {
  console.error(`\n  ${msg}\n`);
  process.exit(1);
}

function main() {
  if (!fs.existsSync(RELEASE)) {
    fail(
      "No release folder found. Build the installers first:\n\n" +
        "    pnpm run build:installer:server\n" +
        "    pnpm run build:installer:student"
    );
  }

  const server = newestMatching(RELEASE, (f) => /server/i.test(f));
  const student = newestMatching(RELEASE, (f) => /student/i.test(f));

  if (!server) fail("No *Server* installer in release/. Run: pnpm run build:installer:server");
  if (!student) fail("No *Student* installer in release/. Run: pnpm run build:installer:student");

  // ── Sanity checks, before anything reaches a USB stick ──
  const problems = [];

  const studentMb = student.size / 1048576;
  if (studentMb > STUDENT_MAX_MB) {
    problems.push(
      `The student installer is ${human(student.size)}, which is too big for a\n` +
        `    network client that has no database. It is almost certainly carrying\n` +
        `    a copy of PostgreSQL.\n\n` +
        `    Fix: make sure package.json's "build.extraResources" lists only\n` +
        `    config.default.json, then rebuild:\n` +
        `        pnpm run build:installer:student`
    );
  }

  if (student.size >= server.size) {
    problems.push(
      `The student installer (${human(student.size)}) is not smaller than the\n` +
        `    server one (${human(server.size)}). The server build ships ~100 MB of\n` +
        `    PostgreSQL, so this means the roles are the wrong way round or the\n` +
        `    student build picked up the server's staged files.\n\n` +
        `    Fix: rebuild both, server first:\n` +
        `        pnpm run build:installer:server\n` +
        `        pnpm run build:installer:student`
    );
  }

  if (problems.length) {
    console.error("\n  Refusing to prepare the USB folders:\n");
    for (const p of problems) console.error("  - " + p + "\n");
    process.exit(1);
  }

  // ── Produce the folders ──
  fs.rmSync(OUT, { recursive: true, force: true });
  const newLibrary = path.join(OUT, "1-NEW-LIBRARY-SERVER");
  const existingPcs = path.join(OUT, "2-STUDENT-PCS");
  fs.mkdirSync(newLibrary, { recursive: true });
  fs.mkdirSync(existingPcs, { recursive: true });

  fs.copyFileSync(server.path, path.join(newLibrary, server.name));
  fs.copyFileSync(student.path, path.join(existingPcs, student.name));

  fs.writeFileSync(
    path.join(newLibrary, "READ ME FIRST.txt"),
    [
      "NEW LIBRARY - SERVER PC",
      "=======================",
      "",
      "1. Copy this whole folder to the server PC.",
      "2. Double-click the .exe and install it.",
      "   Choose 'Only for me (User)', then Install.",
      "3. If Windows shows 'Windows protected your PC',",
      "   click More info, then Run anyway.",
      "4. Launch Aether LMS from the desktop shortcut.",
      "",
      "It creates and starts its own database on first launch;",
      "that first start takes a minute. Nothing else to install.",
      "",
      "ONLY ONE PC IN THE WHOLE SCHOOL GETS THIS FILE.",
      "",
    ].join("\r\n"),
    "utf8"
  );

  fs.writeFileSync(
    path.join(existingPcs, "READ ME FIRST.txt"),
    [
      "STUDENT PCS",
      "===========",
      "",
      "Every student PC, including the ones already in the lab.",
      "",
      "1. Copy the .exe to the PC.",
      "2. Double-click it and install.",
      "3. Launch it. It finds the server on the network by itself;",
      "   nobody types an IP address.",
      "",
      "If the first launch cannot reach the server, check the server is",
      "switched on and on the same network, then close and reopen the app.",
      "",
      "DO NOT install this on the server PC as well.",
      "",
    ].join("\r\n"),
    "utf8"
  );

  // ── Confirm what is where ──
  console.log("\n  USB folders ready in " + path.relative(process.cwd(), OUT) + "\n");
  console.log("  1-NEW-LIBRARY-SERVER\\");
  console.log("      " + server.name + "   (" + human(server.size) + ")   one PC, the new library");
  console.log("");
  console.log("  2-STUDENT-PCS\\");
  console.log("      " + student.name + "  (" + human(student.size) + ")   every student PC");
  console.log("");
  console.log("  Each folder has a READ ME FIRST.txt. The sizes differ correctly:");
  console.log("  the server one carries PostgreSQL, the student one does not.\n");
}

main();
