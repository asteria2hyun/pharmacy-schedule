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
assert.equal(byId.staff.SUMMARY, "근무(직원) 10:00~20:30");
assert.equal(byId.staff["DTSTART;VALUE=DATE"], "20270103");
assert.equal(byId.staff["DTEND;VALUE=DATE"], "20270104");

const repeat = runtime(enabled.files);
await repeat.api.main();
assert.deepEqual(repeat.files, enabled.files);
const updatedData = structuredClone(db);
updatedData.schedules[1].endHour = 9;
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
console.log("PASS: opt-in isolation, legacy bytes, stable UIDs, original UTC work times, requested titles, exclusive all-day dates, leap/year rollover, repeated generation and real time-change propagation.");
