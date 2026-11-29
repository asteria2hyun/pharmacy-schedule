// Run: node scripts/test-generate-ics.mjs
// Optional: node scripts/test-generate-ics.mjs /path/to/generate-ics.mjs
// Uses synthetic schedules and in-memory I/O; no network, credentials or real employee data.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(process.argv[2] || new URL("./generate-ics.mjs", import.meta.url), "utf8");
const marker = "X-PHARMACY-DISPLAY:ALLDAY-WITH-TIME";
const db = {
  employees: [
    { id: "opted", name: "Opted" },
    { id: "legacy", name: "Legacy" },
    { id: "inactive", name: "Inactive", status: "resigned" },
  ],
  schedules: [
    { id: "eight", date: "2027-01-02", pharmacistId: "opted", shiftType: "8pm" },
    { id: "same-day-other", date: "2027-01-02", pharmacistId: "opted", shiftType: "irregular", startHour: 11, endHour: 7 },
    { id: "ten", date: "2027-12-31", pharmacistId: "opted", shiftType: "10pm" },
    { id: "leap", date: "2028-02-29", pharmacistId: "opted", shiftType: "8pm", startHour: 11, endHour: 8.5 },
    { id: "noon", date: "2027-02-06", pharmacistId: "opted", shiftType: "irregular", startHour: 12, endHour: 6 },
    { id: "legacy-shift", date: "2027-01-02", pharmacistId: "legacy", shiftType: "8pm" },
  ],
  staffSchedules: [{ id: "staff", date: "2027-01-03", staffId: "opted" }],
};

function runtime(inputFiles = {}, data = db) {
  const files = { ...inputFiles };
  let fetchCount = 0;
  const context = {
    console: { log() {}, error() {} },
    process: { exit(code) { throw new Error("Unexpected process exit: " + code); } },
    fetch: async () => { fetchCount++; return { ok: true, json: async () => [{ data: structuredClone(data) }] }; },
    writeFileSync: (path, contents) => { files[path] = contents; },
    mkdirSync() {},
    readFileSync(path) {
      if (!(path in files)) throw Object.assign(new Error("Missing fixture"), { code: "ENOENT" });
      return files[path];
    },
  };
  const isolated = source.replace(/^import .* from "node:fs";\r?\n/m, "").replace(/^main\(\)\.catch\([^\n]*\);\s*$/m, "");
  const api = vm.runInNewContext(isolated + "\n({ main, buildIcs });", context);
  return { api, files, get fetchCount() { return fetchCount; } };
}

function events(text) {
  return text.split("BEGIN:VEVENT\r\n").slice(1).map(block => Object.fromEntries(block.split("\r\n").filter(line => line.includes(":")).map(line => {
    const colon = line.indexOf(":");
    return [line.slice(0, colon), line.slice(colon + 1)];
  })));
}

function optIn(text) {
  return text.replace("X-WR-TIMEZONE:Asia/Seoul\r\n", "X-WR-TIMEZONE:Asia/Seoul\r\n" + marker + "\r\n");
}

const baseline = runtime({ "ics/Inactive.ics": "Existing inactive feed must remain untouched." });
await baseline.api.main();
assert.equal(baseline.fetchCount, 1);
const expectedLegacy = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//pharmacy-schedule//KR", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
  "X-WR-CALNAME:Legacy 근무", "X-WR-TIMEZONE:Asia/Seoul", "BEGIN:VEVENT", "UID:legacy-shift@pharmacy-schedule",
  "DTSTAMP:20270101T150000Z", "DTSTART:20270102T010000Z", "DTEND:20270102T110000Z", "SUMMARY:10-8", "END:VEVENT", "END:VCALENDAR",
].join("\r\n");
assert.equal(baseline.files["ics/Legacy.ics"], expectedLegacy);
assert.equal(baseline.files["ics/Inactive.ics"], "Existing inactive feed must remain untouched.");

const target = "ics/Opted.ics";
const enabled = runtime({ ...baseline.files, [target]: optIn(baseline.files[target]) });
await enabled.api.main();
assert.deepEqual(Object.keys(enabled.files).filter(path => enabled.files[path] !== baseline.files[path]), [target]);
assert.equal(enabled.files["schedule.ics"], baseline.files["schedule.ics"]);
assert.equal(enabled.files["ics/Legacy.ics"], expectedLegacy);
assert.equal(enabled.api.buildIcs(db, "", { allDayWithTime: true }), baseline.files["schedule.ics"]);

const before = events(baseline.files[target]);
const after = events(enabled.files[target]);
assert.deepEqual(after.map(event => event.UID), before.map(event => event.UID));
for (let index = 0; index < before.length; index++) {
  assert.equal(after[index]["X-PHARMACY-WORK-START"], before[index].DTSTART);
  assert.equal(after[index]["X-PHARMACY-WORK-END"], before[index].DTEND);
  assert.equal(after[index].DTSTAMP, before[index].DTSTAMP);
  assert.equal(after[index].SEQUENCE, "1");
  assert.equal(after[index].DTSTART, undefined);
  assert.equal(after[index].DTEND, undefined);
}
const byId = Object.fromEntries(after.map(event => [event.UID.split("@")[0], event]));
assert.equal(byId.eight.SUMMARY, "근무 10-8");
assert.equal(byId.ten.SUMMARY, "근무 10-10");
assert.equal(byId.ten["DTSTART;VALUE=DATE"], "20271231");
assert.equal(byId.ten["DTEND;VALUE=DATE"], "20280101");
assert.equal(byId.ten["X-PHARMACY-WORK-END"], "20271231T130000Z");
assert.equal(byId.ten.DESCRIPTION, "실제 근무시간 10:00~22:00 (Asia/Seoul)");
assert.equal(byId.leap["DTEND;VALUE=DATE"], "20280301");
assert.equal(byId.leap.SUMMARY, "근무 11-8:30");
assert.equal(byId.noon.SUMMARY, "근무 12-6");
assert.equal(byId.staff.SUMMARY, "근무(직원) 10-8:30");
assert.equal(byId.staff["DTSTART;VALUE=DATE"], "20270103");
assert.equal(byId.staff["DTEND;VALUE=DATE"], "20270104");

const staffOverrideData = structuredClone(db);
staffOverrideData.staffSchedules[0].startHour = 12;
staffOverrideData.staffSchedules[0].endHour = 6.5;
const staffOverride = runtime(enabled.files, staffOverrideData);
await staffOverride.api.main();
const overriddenStaff = events(staffOverride.files[target]).find(event => event.UID === "staff@pharmacy-schedule");
assert.equal(overriddenStaff.SUMMARY, "근무(직원) 12-6:30");
assert.equal(overriddenStaff.DESCRIPTION, "실제 근무시간 12:00~18:30 (Asia/Seoul)");
assert.equal(overriddenStaff["X-PHARMACY-WORK-START"], "20270103T030000Z");
assert.equal(overriddenStaff["X-PHARMACY-WORK-END"], "20270103T093000Z");

const repeat = runtime(enabled.files);
await repeat.api.main();
assert.deepEqual(repeat.files, enabled.files);
const updatedData = structuredClone(db);
updatedData.schedules.find(schedule => schedule.id === "ten").endHour = 9;
const updated = runtime(enabled.files, updatedData);
await updated.api.main();
const changed = events(updated.files[target]).find(event => event.UID === "ten@pharmacy-schedule");
assert.equal(changed.SUMMARY, "근무 10-9");
assert.equal(changed["X-PHARMACY-WORK-END"], "20271231T120000Z");
assert.notEqual(updated.files[target], enabled.files[target]);

for (const text of [
  baseline.files[target].replace("X-WR-TIMEZONE:Asia/Seoul\r\n", "X-WR-TIMEZONE:Asia/Seoul\r\nX-PHARMACY-DISPLAY:UNKNOWN\r\n"),
  baseline.files[target].replace("BEGIN:VEVENT\r\n", "BEGIN:VEVENT\r\n" + marker + "\r\n"),
]) {
  const disabled = runtime({ ...baseline.files, [target]: text });
  await disabled.api.main();
  assert.equal(disabled.files[target], baseline.files[target]);
}
const externalPrefix = "X-PHARMACY-MANAGED-EXTERNALLY-UID:";
const externalUids = ["staff@pharmacy-schedule", "eight@pharmacy-schedule", "ten@pharmacy-schedule"];
const externalHeader = [...externalUids, externalUids[0]].map(uid => externalPrefix + uid).join("\r\n");
const managedInput = { ...enabled.files, [target]: enabled.files[target].replace(marker + "\r\n", marker + "\r\n" + externalHeader + "\r\n") };
const managed = runtime(managedInput);
await managed.api.main();
const managedEvents = events(managed.files[target]);
assert.equal(managedEvents.length, before.length - 3);
assert.deepEqual(managedEvents.map(event => event.UID), after.filter(event => !externalUids.includes(event.UID)).map(event => event.UID));
assert.ok(managedEvents.some(event => event.UID === "same-day-other@pharmacy-schedule"));
assert.deepEqual(managed.files[target].split("\r\n").filter(line => line.startsWith(externalPrefix)), externalUids.slice().sort().map(uid => externalPrefix + uid));
for (const event of managedEvents) {
  const originalEvent = before.find(item => item.UID === event.UID);
  assert.equal(event["X-PHARMACY-WORK-START"], originalEvent.DTSTART);
  assert.equal(event["X-PHARMACY-WORK-END"], originalEvent.DTEND);
}
for (const path of Object.keys(enabled.files).filter(path => path !== target)) assert.equal(managed.files[path], enabled.files[path]);
assert.equal(managed.api.buildIcs(db, "", { allDayWithTime: true, managedExternallyUids: externalUids }), baseline.files["schedule.ics"]);
const noOpt = runtime({ ...baseline.files, [target]: baseline.files[target].replace("X-WR-TIMEZONE:Asia/Seoul\r\n", "X-WR-TIMEZONE:Asia/Seoul\r\n" + externalHeader + "\r\n") });
await noOpt.api.main();
assert.equal(noOpt.files[target], baseline.files[target]);
const repeatedManaged = runtime(managed.files);
await repeatedManaged.api.main();
assert.deepEqual(repeatedManaged.files, managed.files);
const foldedInput = { ...managed.files, [target]: managed.files[target]
  .replace("X-PHARMACY-DISPLAY:ALLDAY-WITH-TIME", "X-PHARMACY-DISPLAY:ALLDAY-\r\n WITH-TIME")
  .replace(externalPrefix + "staff@pharmacy-schedule", externalPrefix + "staff@pharmacy-\r\n\tschedule") };
const unfolded = runtime(foldedInput);
await unfolded.api.main();
assert.deepEqual(unfolded.files, managed.files);
const legacyWithMetadata = runtime({ ...managed.files, "ics/Legacy.ics": expectedLegacy.replace("X-WR-TIMEZONE:Asia/Seoul\r\n", "X-WR-TIMEZONE:Asia/Seoul\r\n" + externalPrefix + "legacy-shift@pharmacy-schedule\r\n") });
await legacyWithMetadata.api.main();
assert.equal(legacyWithMetadata.files["ics/Legacy.ics"], expectedLegacy);
console.log("PASS: opt-in isolation, legacy bytes, stable UIDs, original UTC work times, requested titles, all-day dates, repeated generation, real time-change propagation and exactly three per-feed UID exclusions without excluding a different UID on the same date.");
