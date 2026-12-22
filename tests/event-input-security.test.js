"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const sqlite3 = require("sqlite3");
const {
  hasValidEventDateRange,
  normalizeCategoryInput,
  normalizeEventDateTimes,
  normalizeMultiDaySchedule,
  requiredEventFields,
} = require("../lib/event-input");
const { findLikelyEventDuplicates } = require("../lib/event-dedupe");

function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function waitForHealth(baseUrl) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { if ((await fetch(`${baseUrl}/health`)).ok) return; } catch {}
    await wait(100);
  }
  throw new Error("Test API did not start.");
}

function execSql(filename, sql) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(filename);
    db.exec(sql, (error) => { db.close(); error ? reject(error) : resolve(); });
  });
}

test("shared event input keeps Pacific local times, default duration, and baseline validation consistent", () => {
  const normalized = normalizeEventDateTimes({
    startDateTime: "2026-11-01T01:30",
    endDateTime: "",
    defaultEndHours: 1,
  });
  assert.match(normalized.startDateTime, /^2026-11-01T01:30:00-/);
  assert.equal(hasValidEventDateRange(normalized.startDateTime, normalized.endDateTime), true);
  assert.deepEqual(requiredEventFields({ title: "A", description: "", location: "Hall" }), ["description", "startDateTime", "endDateTime", "organizer"]);
  assert.deepEqual(normalizeCategoryInput([" Music ", "", "Food & Drink"]), ["Music", "Food & Drink"]);
  assert.deepEqual(normalizeMultiDaySchedule('[{"date":"2026-10-10","startTime":"09:00","endTime":"17:00"},{"date":"bad","startTime":"09:00","endTime":"17:00"}]'), [
    { date: "2026-10-10", startTime: "09:00", endTime: "17:00" },
  ]);
});

test("production refuses implicit bootstrap credentials", () => {
  const env = { ...process.env, NODE_ENV: "production" };
  delete env.ADMIN_USER;
  delete env.ADMIN_PASS;
  const result = spawnSync(process.execPath, ["server.js"], {
    cwd: path.resolve(__dirname, ".."),
    env,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}\n${result.stdout}`, /Non-development runtimes require ADMIN_USER and ADMIN_PASS/);
});

test("duplicate detection remains advisory and requires meaningful event evidence", () => {
  const matches = findLikelyEventDuplicates({
    title: "Community Concert", location: "Town Hall", organizer: "Arts Council",
    startDateTime: "2026-10-20T18:00:00-07:00", ticketUrl: "https://tickets.example.test/concert?utm_source=mail",
  }, [
    {
      id: 1, title: "Community Concert", location: "Town Hall", organizer: "Arts Council",
      startDateTime: "2026-10-20T19:00:00-07:00", ticketUrl: "https://tickets.example.test/concert",
    },
    {
      id: 2, title: "Community Concert", location: "Other Hall", organizer: "Other Group",
      startDateTime: "2026-12-20T18:00:00-08:00", ticketUrl: "https://tickets.example.test/other",
    },
  ]);
  assert.deepEqual(matches.map((item) => item.id), [1]);
  assert.equal(matches[0].isLikelyDuplicate, true);
});

test("public submissions and engagement writes are rate limited without affecting normal requests", async (t) => {
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencircle-public-write-security-"));
  const dbPath = path.join(testDir, "opencircle.db");
  const port = 37000 + Math.floor(Math.random() * 1000);
  const baseUrl = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["server.js"], {
    cwd: path.resolve(__dirname, ".."),
    env: { ...process.env, DB_PATH: dbPath, PORT: String(port) },
    stdio: "ignore",
  });
  t.after(() => { server.kill(); fs.rmSync(testDir, { recursive: true, force: true }); });
  await waitForHealth(baseUrl);

  const submission = {
    title: "Rate limited event", description: "A complete description", location: "Town Hall", organizer: "Organizer",
    startDateTime: "2026-10-20T18:00", endDateTime: "2026-10-20T20:00",
  };
  for (let index = 0; index < 8; index += 1) {
    const response = await fetch(`${baseUrl}/events/submit`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...submission, title: `Rate limited event ${index}` }),
    });
    assert.equal(response.status, 200);
  }
  const limitedSubmission = await fetch(`${baseUrl}/events/submit`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(submission),
  });
  assert.equal(limitedSubmission.status, 429);
  assert.equal(limitedSubmission.headers.get("retry-after"), "900");

  await execSql(dbPath, "INSERT INTO events (city, slug, title, ticketUrl, startDateTime, endDateTime) VALUES ('Enumclaw', 'engagement-event', 'Engagement Event', 'https://tickets.example.test/event', '2026-10-20T18:00:00-07:00', '2026-10-20T20:00:00-07:00')");
  assert.equal((await fetch(`${baseUrl}/events/1/ticket-click`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}),
  })).status, 200);
  for (let index = 0; index < 60; index += 1) {
    const response = await fetch(`${baseUrl}/events/1/engagement`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ goingDelta: 1 }),
    });
    assert.equal(response.status, 200);
  }
  const limitedEngagement = await fetch(`${baseUrl}/events/1/engagement`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ goingDelta: 1 }),
  });
  assert.equal(limitedEngagement.status, 429);
  assert.equal(limitedEngagement.headers.get("retry-after"), "900");
});

test("duplicate explanations preserve baseline scores and deferred edge cases", () => {
  const original = {
    title: "Community Concert", location: "Town Hall", organizer: "Arts Council",
    startDateTime: "2027-01-10T14:00:00-08:00",
  };
  const cases = [
    ["identical", {}, {}, 126],
    ["similar title", {}, { title: "Community Concerts" }, 94],
    ["separate evening performance", {}, { startDateTime: "2027-01-10T19:00:00-08:00" }, 84],
    ["separate annual edition", {}, { startDateTime: "2028-01-10T14:00:00-08:00" }, 70],
    ["same registration page only", { ticketUrl: "https://example.test/?ref=fixture" },
      { title: "Puppet Show", location: "", organizer: "", startDateTime: "", ticketUrl: "https://example.test/?ref=fixture" }, 65],
    ["recurring series and standalone on a later date", {}, {
      hasRecurrence: 1, recurrenceRule: { type: "weekly", byDay: ["SU"] },
      startDateTime: "2027-01-03T14:00:00-08:00",
    }, 70],
    ["later occurrence with different location and organizer", {}, {
      hasRecurrence: 1, recurrenceRule: { type: "weekly", byDay: ["SU"] },
      startDateTime: "2027-01-03T14:00:00-08:00", location: "", organizer: "",
    }, null],
    ["all-day and timed on the same date", {}, { startDateTime: "2027-01-10T00:00:00-08:00" }, 112],
    ["missing fields", { location: "", organizer: "", startDateTime: "" },
      { location: "", organizer: "", startDateTime: "" }, null],
  ];
  for (const [name, incoming, stored, score] of cases) {
    const [match] = findLikelyEventDuplicates({ ...original, ...incoming }, [{ ...original, ...stored }]);
    assert.equal(match?.score ?? null, score, name);
  }
  const [sharedLink] = findLikelyEventDuplicates(
    { ticketUrl: "https://example.test/?ref=fixture" },
    [{ ticketUrl: "https://example.test/?ref=fixture" }],
  );
  assert.deepEqual(sharedLink.explanation.criteria, ["shared-url"]);
  assert.deepEqual(sharedLink.explanation.triggers, ["shared-url", "score-threshold"]);
  assert.deepEqual(sharedLink.explanation.unavailable, ["title", "location", "organizer", "start"]);
  assert.doesNotMatch(JSON.stringify(sharedLink.explanation), /example\.test|ref=/);
});

test("dashboard duplicate warnings disclose only authorized records and preserve the save", async (t) => {
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencircle-duplicate-warning-"));
  const dbPath = path.join(testDir, "test.db");
  const port = 39000 + Math.floor(Math.random() * 1000);
  const baseUrl = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["server.js"], {
    cwd: path.resolve(__dirname, ".."),
    env: { ...process.env, NODE_ENV: "development", DB_PATH: dbPath, UPLOADS_DIR: testDir, PORT: String(port) },
    stdio: "ignore",
  });
  t.after(() => { server.kill(); fs.rmSync(testDir, { recursive: true, force: true }); });
  await waitForHealth(baseUrl);

  const { hashPassword } = require("../lib/auth");
  const password = "Local fixture password 1!";
  const hash = await hashPassword(password);
  await execSql(dbPath, `
    INSERT INTO users (email, username, passwordHash, role, city, permissionsJson) VALUES
      ('manager@example.test','manager','${hash}','developer','Enumclaw','{"cityAccess":["Enumclaw"]}'),
      ('organizer@example.test','my-organizer','${hash}','organizer','Enumclaw','{"cityAccess":["Enumclaw"]}');
    INSERT INTO events (id,city,slug,title,organizer,location,startDateTime,endDateTime,ticketUrl,archived) VALUES
      (11,'Enumclaw','published','Public <Show>','Another organizer','Public Room','2027-01-10T14:00:00-08:00','2027-01-10T16:00:00-08:00','https://example.test/register?fixture=private-query',0),
      (12,'Enumclaw','archived','Pending Private Titles','Another organizer','Private room','2027-01-10T14:00:00-08:00','2027-01-10T16:00:00-08:00','https://example.test/pending',1),
      (13,'Buckley','wrong-city','Pending Private Title','Another organizer','Private room','2027-01-10T14:00:00-08:00','2027-01-10T16:00:00-08:00','https://example.test/pending',0);
    INSERT INTO pending_events (id,city,title,organizer,description,location,startDateTime,endDateTime,ticketUrl) VALUES
      (21,'Enumclaw','Pending Private Title','Another organizer','Private description','Private location','2027-01-10T14:00:00-08:00','2027-01-10T16:00:00-08:00','https://example.test/pending'),
      (22,'Buckley','Pending Private Title','Another organizer','Private description','Private location','2027-01-10T14:00:00-08:00','2027-01-10T16:00:00-08:00','https://example.test/pending');
  `);
  const signIn = async username => {
    const response = await fetch(baseUrl + "/login", {
      method: "POST", redirect: "manual", body: new URLSearchParams({ username, password }),
    });
    assert.equal(response.status, 302);
    return response.headers.get("set-cookie").split(";", 1)[0];
  };
  const manager = await signIn("manager");
  const organizer = await signIn("my-organizer");
  const baseForm = {
    city: "Enumclaw", title: "Pending Private Title", description: "Fixture description",
    organizer: "My Organizer", location: "Different hall", startDateTime: "2027-01-10T14:00",
    endDateTime: "2027-01-10T16:00", ticketUrl: "https://example.test/pending",
  };
  const save = (cookie, changes = {}, json = true) => fetch(baseUrl + "/admin/events", {
    method: "POST", redirect: "manual",
    headers: { cookie, ...(json && { "x-opencircle-event-editor": "1" }) },
    body: new URLSearchParams({ ...baseForm, ...changes }),
  });

  const managerWarning = await save(manager);
  assert.equal(managerWarning.status, 409);
  assert.match(managerWarning.headers.get("cache-control"), /no-store/);
  const details = await managerWarning.json();
  assert.deepEqual(details.duplicates, ["Pending Private Title"]);
  assert.equal(details.duplicateDetails[0].reviewHref, "/admin/create-events?pending=21");
  assert.deepEqual(details.duplicateDetails[0].explanation.triggers, ["score-threshold", "title-and-time-threshold"]);
  assert.ok(details.duplicateDetails[0].explanation.criteria.some(({ code }) => code === "same-start"));
  const deniedReview = await fetch(baseUrl + details.duplicateDetails[0].reviewHref, { headers: { cookie: organizer } });
  assert.equal(deniedReview.status, 403);
  assert.equal((await fetch(baseUrl + details.duplicateDetails[0].reviewHref, { headers: { cookie: manager } })).status, 200);
  const editorWarning = await save(manager, { title: "Public <Show>", ticketUrl: "https://example.test/register?fixture=private-query" }, false);
  assert.equal(editorWarning.status, 409);
  const html = await editorWarning.text();
  assert.match(html, /Public &lt;Show&gt;/);
  assert.match(html, /target="_blank"/);
  assert.doesNotMatch(html.split('<form method="POST"')[0], /private-query/);

  const organizerWarning = await save(organizer, {
    title: "Public <Show>", ticketUrl: "https://example.test/register?fixture=private-query",
  });
  assert.equal(organizerWarning.status, 409);
  const organizerDetails = await organizerWarning.json();
  assert.deepEqual(organizerDetails.duplicates, ["Public <Show>"]);
  assert.equal(organizerDetails.duplicateDetails[0].reviewHref, "/events/11");
  assert.doesNotMatch(JSON.stringify(organizerDetails), /private-query|Pending Private|Other City|Archived Secret/);
  assert.equal((await save(organizer, { pendingId: "22", forceDuplicateSave: "1" })).status, 403);
  assert.equal((await save(organizer, { title: "", forceDuplicateSave: "1" })).status, 400);

  await execSql(dbPath, `
    INSERT INTO pending_events (id,city,title,organizer,location,startDateTime,endDateTime,ticketUrl)
    VALUES (23,'Enumclaw','Never disclose this','Another organizer','Private room','2027-01-10T14:00:00-08:00','2027-01-10T16:00:00-08:00','https://example.test/other-pending')
  `);
  assert.equal((await save(organizer, { title: "Never disclose this", ticketUrl: "https://example.test/other-pending" }, false)).status, 302);
  assert.equal((await save(manager, {
    id: "11", title: "Public <Show>", ticketUrl: "https://example.test/register?fixture=private-query",
  })).status, 302, "an edit excludes the current event");
  const confirm = await save(manager, {
    id: "11", title: "Public <Show>", ticketUrl: "https://example.test/register?fixture=private-query",
    forceDuplicateSave: "1", imageUrl: "https://example.test/flyer.jpg",
  });
  assert.equal(confirm.status, 302);
  const updated = (await (await fetch(baseUrl + "/events/11")).json()).data;
  assert.equal(updated.title, "Public <Show>");
  assert.equal(updated.imageUrl, "https://example.test/flyer.jpg");
  assert.equal((await save(manager, {
    pendingId: "21", title: "Approved pending fixture",
    startDateTime: "2027-10-10T14:00", endDateTime: "2027-10-10T16:00",
  })).status, 302);

  await execSql(dbPath, `
    INSERT INTO pending_events (id,city,title,organizer,location,startDateTime,endDateTime,ticketUrl,hasRecurrence,recurrenceRule)
    VALUES (31,'Enumclaw','Private Weekly Series','Another organizer','Private Room',
      '2027-01-05T14:00:00-08:00','2027-01-05T16:00:00-08:00','https://example.test/private',1,'{"type":"weekly","byDay":["TU"]}');
    INSERT INTO events (id,city,slug,title,description,organizer,location,startDateTime,endDateTime,ticketUrl,hasRecurrence,recurrenceRule)
    VALUES (41,'Enumclaw','weekly-arts-series','Weekly Arts Series','Fixture','my-organizer','Public Room',
      '2027-01-05T14:00:00-08:00','2027-01-05T16:00:00-08:00','https://example.test/art',1,'{"type":"weekly","byDay":["TU"]}');
  `);
  const later = { startDateTime: "2027-02-02T14:00", endDateTime: "2027-02-02T16:00" };
  const pendingSeries = { ...later, title: "Private Weekly Series", location: "Private Room", ticketUrl: "https://example.test/private" };
  const pendingMatch = await save(manager, pendingSeries);
  assert.equal(pendingMatch.status, 409);
  const [pendingDetail] = (await pendingMatch.json()).duplicateDetails;
  assert.equal(pendingDetail.reviewHref, "/admin/create-events?pending=31");
  assert.equal(pendingDetail.occurrence.existingStartDateTime, "2027-02-02T14:00:00-08:00");
  assert.equal((await save(organizer, pendingSeries, false)).status, 302);

  const weekly = { title: "Weekly Arts Series", location: "Public Room", ticketUrl: "https://example.test/art" };
  const standalone = await save(organizer, { ...weekly, ...later });
  assert.equal(standalone.status, 409);
  const [occurrenceDetail] = (await standalone.json()).duplicateDetails;
  assert.equal(occurrenceDetail.reviewHref, "/admin/create-events?edit=41");
  assert.equal(occurrenceDetail.occurrence.candidateRecurring, true);
  assert.equal(occurrenceDetail.occurrence.submittedRecurring, false);
  assert.match(occurrenceDetail.date, /Feb 2, 2027 at 2:00 PM/);

  const custom = {
    ...weekly, ...later, organizer: "My Organizer", hasRecurrence: "1", eventTypeChoice: "recurring",
    recurrenceType: "custom", imageUrl: "https://example.test/recurring-flyer.jpg",
    recurrenceDatesJson: JSON.stringify([
      { date: "2027-02-02", start: "2027-02-02T14:00:00-08:00", end: "2027-02-02T16:00:00-08:00" },
      { date: "2027-02-03", start: "2027-02-03T18:00:00-08:00", end: "2027-02-03T20:30:00-08:00" },
    ]),
  };
  const fallback = await save(manager, custom, false);
  assert.equal(fallback.status, 409);
  assert.match(await fallback.text(), /Your occurrence · Feb 2, 2027 at 2:00 PM/);
  const forced = await save(manager, { ...custom, forceDuplicateSave: "1" });
  assert.equal(forced.status, 302);
  const published = (await (await fetch(baseUrl + "/events/weekly-arts-series-2")).json()).data;
  assert.equal(published.imageUrl, custom.imageUrl);
  assert.deepEqual(published.recurrenceRule.items, JSON.parse(custom.recurrenceDatesJson));
  assert.equal((await save(manager, {
    ...custom, id: "41", recurrenceDatesJson: "[]", recurrenceType: "weekly",
    startDateTime: "2027-01-05T14:00", endDateTime: "2027-01-05T16:00",
    weeklyByDay: "TU", recurrenceUntilDate: "2027-01-26",
  })).status, 302, "editing a series excludes its own occurrences");


  await execSql(dbPath, `
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100)
    INSERT INTO pending_events (city,title,location,organizer,startDateTime,endDateTime,hasRecurrence,recurrenceRule)
    SELECT 'Enumclaw','Weekly Arts Series','Restricted room','Another organizer','2027-01-05T14:00:00-08:00',
           '2027-01-05T16:00:00-08:00',1,'{"type":"weekly","byDay":["TU"],"interval":'||i||'}'
    FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<97)
    INSERT INTO events (city,slug,title,location,organizer,startDateTime,endDateTime,hasRecurrence,recurrenceRule)
    SELECT 'Enumclaw','capacity-fixture-'||i,'Capacity Check','Public Room','My Organizer',
           '2027-01-05T14:00:00-08:00','2027-01-05T16:00:00-08:00',1,'{"type":"weekly","byDay":["WE"],"interval":'||i||'}'
    FROM n;
    INSERT INTO events (city,slug,title,location,organizer,startDateTime,endDateTime)
    VALUES ('Enumclaw','capacity-fixture','Capacity Check','Public Room','My Organizer',
            '2027-02-02T14:00:00-08:00','2027-02-02T16:00:00-08:00');
  `);
  const privateRows = await (await save(organizer, { ...weekly, ...later })).json();
  assert.deepEqual(privateRows.duplicateCheck, { complete: true });
  assert.doesNotMatch(JSON.stringify(privateRows), /Restricted room|pending=|Pending submission/);

  const capacity = { ...later, title: "Capacity Check", location: "Public Room" };
  const limitedWarning = await save(manager, capacity);
  assert.equal(limitedWarning.status, 409);
  const limited = await limitedWarning.json();
  assert.deepEqual(limited.duplicateCheck, { complete: false });
  assert.deepEqual(limited.duplicates, ["Capacity Check"]);
  const nativeLimited = await save(manager, capacity, false);
  assert.match(await nativeLimited.text(), /Duplicate checking was limited/);
  const limitedSave = await save(manager, {
    ...capacity, startDateTime: "2027-02-09T14:00", endDateTime: "2027-02-09T16:00",
  });
  assert.equal(limitedSave.status, 302);
  const limitedRedirect = new URL(limitedSave.headers.get("location"), baseUrl);
  assert.equal(limitedRedirect.searchParams.get("eventCreated"), "1");
  assert.equal(limitedRedirect.searchParams.get("duplicateCheckLimited"), "1");
  assert.match(await (await fetch(limitedRedirect, { headers: { cookie: manager } })).text(), /Duplicate checking was limited/);

});

test("session-aware editor matching reduces false positives without changing legacy import matching", () => {
  const event = {
    title: "Community Art Show", organizer: "Arts Council", location: "Town Hall",
    ticketUrl: "https://example.test/calendar", startDateTime: "2027-01-10T10:00:00-08:00",
    endDateTime: "2027-01-10T11:00:00-08:00",
  };
  const examples = [
    ["exact session", {}, {}, true, "same-start"],
    ["similar title", {}, { title: "Community Arts Show" }, true, "same-start"],
    ["small time error", {}, { startDateTime: "2027-01-10T10:10:00-08:00" }, true, "near-start"],
    ["same schedule with missing optional details",
      { organizer: "", location: "", ticketUrl: "" }, { organizer: "", location: "", ticketUrl: "", endDateTime: "" },
      true, "same-start"],
    ["missing start", {}, { startDateTime: "" }, true, null],
    ["morning and evening performances", {},
      { startDateTime: "2027-01-10T19:00:00-08:00", endDateTime: "2027-01-10T20:00:00-08:00" }, true, null],
    ["consecutive short performances", { endDateTime: "2027-01-10T10:15:00-08:00" },
      { startDateTime: "2027-01-10T10:15:00-08:00", endDateTime: "2027-01-10T10:30:00-08:00" }, true, null],
    ["shared link with a different title", {}, { title: "Unrelated Book Sale" }, true, null],
    ["different date using the same venue", {},
      { startDateTime: "2027-01-11T10:00:00-08:00", endDateTime: "2027-01-11T11:00:00-08:00" }, true, null],
    ["following annual edition", {},
      { startDateTime: "2028-01-10T10:00:00-08:00", endDateTime: "2028-01-10T11:00:00-08:00" }, true, null],
    ["same annual edition using a different link", {}, { ticketUrl: "https://example.test/2027-edition" }, true, "same-start"],
    ["midnight date typo with overlapping schedules",
      { startDateTime: "2027-01-10T23:55:00-08:00", endDateTime: "2027-01-11T02:00:00-08:00" },
      { startDateTime: "2027-01-11T00:05:00-08:00", endDateTime: "2027-01-11T02:00:00-08:00" }, true, "near-start"],
    ["same all-day event", { startDateTime: "2027-01-10T00:00:00-08:00", endDateTime: "2027-01-11T00:00:00-08:00" },
      { startDateTime: "2027-01-10T00:00:00-08:00", endDateTime: "2027-01-11T00:00:00-08:00" }, true, "same-start"],
    ["multi-day listing with a one-day start error",
      { endDateTime: "2027-01-14T11:00:00-08:00" },
      { startDateTime: "2027-01-11T10:00:00-08:00", endDateTime: "2027-01-14T11:00:00-08:00" }, true, "overlapping-session"],
    ["same recurring-series template", { hasRecurrence: 1 }, { hasRecurrence: 1 }, true, "same-start"],
    ["a generated occurrence with no corresponding stored start",
      { hasRecurrence: 1, recurrenceRule: { type: "weekly", byDay: ["SU"] } },
      { startDateTime: "2027-01-17T10:00:00-08:00", endDateTime: "2027-01-17T11:00:00-08:00" }, true, null],
  ];
  for (const [label, incoming, stored, legacyMatch, sessionCriterion] of examples) {
    const submitted = { ...event, ...incoming };
    const candidates = [{ ...event, ...stored }];
    const [before] = findLikelyEventDuplicates(submitted, candidates);
    const [after] = findLikelyEventDuplicates(submitted, candidates, { requireMatchingSession: true });
    assert.equal(Boolean(before), legacyMatch, label);
    assert.equal(Boolean(after), Boolean(sessionCriterion), label);
    if (after) {
      assert.equal(after.score, before.score, label);
      assert.ok(after.explanation.criteria.includes(sessionCriterion), label);
      assert.ok(!after.explanation.triggers.includes("shared-url"), label);
    }
  }
});

test("dashboard matching uses generated occurrences within a bounded comparison", async () => {
  const { generateOccurrences } = require("../routes/events");
  const { findEventOccurrenceDuplicates } = require("../lib/event-dedupe-occurrences");
  const base = {
    id: 1, title: "Community Art Show", organizer: "Arts Council", location: "Town Hall",
    ticketUrl: "https://example.test/calendar", startDateTime: "2027-01-05T14:00:00-08:00",
    endDateTime: "2027-01-05T16:00:00-08:00",
  };
  const series = { ...base, hasRecurrence: 1, recurrenceRule: { type: "weekly", byDay: ["TU"] } };
  const options = { generateOccurrences, normalizeRowTimes: row => row };
  const on = (date, starts = "14:00", ends = "16:00", offset = "-08:00") => ({
    ...base, id: 2, startDateTime: `${date}T${starts}:00${offset}`, endDateTime: `${date}T${ends}:00${offset}`,
  });
  const matches = async (submitted, candidate) => (await findEventOccurrenceDuplicates(submitted, [candidate], options)).matches;
  for (const date of ["2027-01-05", "2027-01-12", "2027-02-02"]) {
    const [match] = await matches(on(date), series);
    assert.ok(match, date);
    assert.equal(match.occurrenceDate, date);
    assert.equal(match.occurrenceMatch.candidateRecurring, true);
    if (date !== "2027-01-05") {
      assert.equal(findLikelyEventDuplicates(on(date), [series], { requireMatchingSession: true }).length, 0);
    }
  }
  assert.equal((await matches(on("2027-02-03"), series)).length, 0);
  assert.equal((await matches(on("2027-02-02", "19:00", "21:00"), series)).length, 0);
  assert.equal((await matches(on("2027-02-02", "16:00", "18:00"), series)).length, 0);
  assert.equal((await matches({ ...on("2027-02-02"), title: "Unrelated Book Sale" }, series)).length, 0);
  assert.equal((await matches(series, on("2027-02-02")))[0].occurrenceMatch.submittedStartDateTime, "2027-02-02T14:00:00-08:00");
  assert.equal((await matches(series, { ...series, id: 2 })).length, 1);
  assert.equal((await matches(series, { ...series, ...on("2027-01-19") })).length, 1);
  assert.equal((await matches(series, { ...series, recurrenceRule: { type: "weekly", byDay: ["WE"] } })).length, 0);
  assert.equal((await matches(series, { ...series, ...on("2027-01-05", "09:00", "11:00") })).length, 0);
  assert.equal((await matches(on("2027-03-16", "14:00", "16:00", "-07:00"), series))[0].occurrenceDate, "2027-03-16");
  assert.equal((await matches(on("2027-02-02"), { ...series, lifecycleState: "cancelled" })).length, 0);
  assert.equal((await matches(on("2027-02-02"), { ...series, recurrenceUntilDate: "2027-01-26" })).length, 0);
  assert.equal((await matches(series, on("2029-01-02"))).length, 0);
  assert.equal((await matches(on("2029-01-02"), series)).length, 1, "a standalone save centers on its own date");
  assert.equal((await matches(on("2027-02-05"), { ...series, recurrenceRule: { type: "monthly", byMonthday: 5 } })).length, 1);
  assert.equal((await matches(on("2028-01-05"), { ...series, recurrenceRule: { type: "annual", byMonth: 1, byMonthday: 5 } })).length, 1);

  const changed = on("2027-02-02", "20:00", "23:00");
  const custom = { ...series, recurrenceRule: { type: "custom", items: [{
    date: "2027-02-02", start: changed.startDateTime, end: changed.endDateTime,
  }] } };
  assert.equal((await matches(changed, custom))[0].endDateTime, changed.endDateTime);
  assert.equal((await matches(on("2027-02-02"), custom)).length, 0);
  assert.equal((await matches(on("2027-01-05"), custom)).length, 0, "a removed specific date is not restored from the parent");
  assert.equal((await matches(on("2027-02-02"), {
    ...series, recurrenceRule: { type: "custom" }, recurrenceDates: ["2027-02-02"],
  })).length, 1);
  for (const [start, end] of [
    ["2027-01-05T22:00:00-08:00", "2027-01-06T02:00:00-08:00"],
    ["2027-01-05T00:00:00-08:00", "2027-01-07T00:00:00-08:00"],
  ]) {
    const longSeries = { ...series, startDateTime: start, endDateTime: end };
    assert.equal((await matches({
      ...base, startDateTime: start.replace("01-05", "02-02"),
      endDateTime: end.replace("01-06", "02-03").replace("01-07", "02-04"),
    }, longSeries)).length, 1);
  }
  const windows = [];
  await findEventOccurrenceDuplicates(series, [{ ...series, id: 2 }, { ...series, id: 3 }], {
    ...options,
    generateOccurrences: (row, from, to) => {
      windows.push([row.id, Math.ceil((to - from) / 86400000)]);
      return generateOccurrences(row, from, to);
    },
  });
  assert.deepEqual([...new Set(windows.map(([id]) => id))], [1, 2], "the equivalent candidate schedule is reused");
  assert.ok(windows.length > 2);
  assert.ok(windows.every(([, days]) => days <= 18), "weekly generator calls use bounded windows");

  const expanded = new Set();
  const recurringCandidates = Array.from({ length: 105 }, (_, index) => ({
    ...series, id: index + 10, recurrenceRule: { type: "weekly", byDay: ["TU"], interval: index + 1 },
  }));
  const results = await findEventOccurrenceDuplicates(on("2027-02-02"), recurringCandidates, {
    ...options,
    generateOccurrences: row => {
      expanded.add(row.id);
      const { startDateTime, endDateTime } = on("2027-02-02");
      return [{ startDateTime, endDateTime, occurrenceDate: "2027-02-02" }];
    },
  });
  assert.equal(expanded.size, 96);
  assert.equal(results.matches.length, 96);
  assert.equal(results.complete, false);
  assert.equal(results.matches.at(-1).id, 105);
});

test("recurrence scan preserves legacy Sunday sessions across both DST transitions", async () => {
  const { generateOccurrences } = require("../routes/events");
  const { findEventOccurrenceDuplicates } = require("../lib/event-dedupe-occurrences");
  const options = { generateOccurrences, normalizeRowTimes: row => row, timezone: "America/Los_Angeles" };
  const base = {
    title: "Sunday community class", organizer: "Arts Council", location: "Hall", hasRecurrence: 1,
    startDateTime: "2027-01-03T23:30:00-08:00", endDateTime: "2027-01-04T00:30:00-08:00",
  };

  for (const [date, next, offset] of [
    ["2027-03-14", "2027-03-15", "-07:00"],
    ["2027-11-07", "2027-11-08", "-08:00"],
  ]) {
    const start = `${date}T23:30:00${offset}`;
    const end = `${next}T00:30:00${offset}`;
    const standalone = { ...base, hasRecurrence: 0, startDateTime: start, endDateTime: end };
    const custom = { ...base, recurrenceRule: { type: "custom", items: [{ date, start, end }] } };

    for (const recurrenceStartDate of [null, "2027-01-03"]) {
      const weekly = { ...base, recurrenceStartDate, recurrenceRule: { type: "weekly", byDay: ["SU"] } };
      const [publicOccurrence] = generateOccurrences(weekly, Date.parse(start) - 4 * 3600000, Date.parse(end) + 1);
      assert.equal(publicOccurrence.startDateTime, start);
      assert.equal(publicOccurrence.endDateTime, end);
      for (const [submitted, candidate] of [[custom, weekly], [standalone, weekly], [weekly, standalone]]) {
        const result = await findEventOccurrenceDuplicates(submitted, [candidate], options);
        assert.equal(result.complete, true);
        assert.equal(result.matches.length, 1);
        assert.equal(result.matches[0].startDateTime, publicOccurrence.startDateTime);
        assert.equal(result.matches[0].endDateTime, publicOccurrence.endDateTime);
      }
    }
  }
});

test("recurrence scan prunes expired schedules, reuses schedules, and reports only actual budget truncation", async () => {
  const { generateOccurrences } = require("../routes/events");
  const { findEventOccurrenceDuplicates } = require("../lib/event-dedupe-occurrences");
  const base = {
    title: "Daily community class", organizer: "Arts Council", location: "Hall",
    startDateTime: "2027-01-05T14:00:00-08:00", endDateTime: "2027-01-05T16:00:00-08:00",
  };
  const active = { ...base, hasRecurrence: 1, recurrenceRule: { type: "weekly", byDay: ["TU"] } };
  const incoming = { ...base, startDateTime: "2027-02-02T14:00:00-08:00", endDateTime: "2027-02-02T16:00:00-08:00" };
  const expired = Array.from({ length: 96 }, (_, index) => ({
    ...active, id: index + 1, recurrenceUntilDate: "2027-01-12", recurrenceRule: { ...active.recurrenceRule, interval: index + 1 },
  }));
  let expansions = 0;
  const options = {
    generateOccurrences(...args) {
      expansions++;
      return generateOccurrences(...args);
    },
    normalizeRowTimes: row => row,
    timezone: "America/Los_Angeles",
  };
  const result = await findEventOccurrenceDuplicates(incoming, [
    ...expired, { ...active, id: 97 }, { ...active, id: 98 },
    { ...active, id: 99, recurrenceRule: { type: "weekly", byDay: ["WE"] } },
  ], options);
  assert.equal(expansions, 6, "two eligible schedules each used three bounded calls");
  assert.deepEqual(result.matches.map(record => record.id), [97, 98]);
  assert.equal(result.complete, true);

  const daily = { ...active, recurrenceRule: { type: "weekly", byDay: ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] } };
  let timerRan = false;
  const timer = setTimeout(() => { timerRan = true; }, 0);
  const dense = await findEventOccurrenceDuplicates(daily, Array.from({ length: 20 }, (_, id) => ({ ...daily, id })), options);
  clearTimeout(timer);
  assert.equal(timerRan, true, "the scan allows another request turn to run");
  assert.equal(dense.matches.length, 20);
  assert.equal(dense.complete, true);

  const t = Date.parse(base.startDateTime);
  const custom = {
    ...active, recurrenceRule: { type: "custom", items: Array.from({ length: 401 }, (_, index) => ({
      start: new Date(t + index * 900000).toISOString(), end: new Date(t + index * 900000 + 300000).toISOString(),
    })) },
  };
  const fixture = index => ({
    ...base, id: index, startDateTime: custom.recurrenceRule.items[index].start,
    endDateTime: custom.recurrenceRule.items[index].end,
  });
  const capped = await findEventOccurrenceDuplicates(custom, [fixture(399), fixture(400)], options);
  assert.deepEqual(capped.matches.map(record => record.id), [399]);
  assert.equal(capped.complete, false);

  const item = (date, start, end) => ({ start: `${date}T${start}:00-08:00`, end: `${date}T${end}:00-08:00` });
  const weak = item("2027-02-01", "13:35", "14:35");
  const early = item("2027-02-01", "14:00", "15:00");
  const exact = item("2027-02-02", "14:00", "15:00");
  const schedule = items => ({ ...active, recurrenceRule: { type: "custom", items } });
  for (const [count, complete] of [[35, true], [36, false]]) {
    const limited = await findEventOccurrenceDuplicates(
      schedule([...Array(count).fill(early), exact]),
      [schedule([...Array(34).fill(weak), exact])], options,
    );
    assert.equal(limited.complete, complete);
    assert.equal(limited.matches.length, Number(complete));
  }
});

test("large unsorted specific-date schedules generate only bounded chronological batches", async () => {
  const { generateOccurrences } = require("../routes/events");
  const { findEventOccurrenceDuplicates } = require("../lib/event-dedupe-occurrences");
  const base = {
    title: "Specific-date community classes", location: "Hall", organizer: "Arts Council",
    startDateTime: "2027-01-04T14:00:00-08:00", endDateTime: "2027-01-04T14:10:00-08:00",
  };
  const start = Date.parse(base.startDateTime);
  const items = Array.from({ length: 9000 }, (_, index) => ({
    start: new Date(start + index * 1800000).toISOString(),
    end: new Date(start + index * 1800000 + 600000).toISOString(),
  }));
  const custom = { ...base, hasRecurrence: 1, recurrenceRule: { type: "custom", items: items.slice().reverse() } };
  const standalone = index => ({
    ...base, id: index, startDateTime: items[index].start, endDateTime: items[index].end,
  });
  let generated = 0;
  const batchSizes = [];
  const result = await findEventOccurrenceDuplicates(custom, [standalone(399), standalone(400)], {
    timezone: "America/Los_Angeles", normalizeRowTimes: row => row,
    generateOccurrences: (row, from, to) => {
      batchSizes.push(row.recurrenceRule.items.length);
      const batch = generateOccurrences(row, from, to);
      generated += batch.length;
      return batch;
    },
  });
  assert.equal(result.complete, false);
  assert.deepEqual(result.matches.map(match => match.id), [399]);
  assert.equal(result.matches[0].startDateTime, items[399].start);
  assert.ok(batchSizes.every(size => size <= 64));
  assert.ok(generated > 400 && generated <= 464, "only one batch crosses the 400-occurrence cap");
});

test("daily schedule reuse is exact in-window and distinct schedules retain the global work bound", async () => {
  const { generateOccurrences } = require("../routes/events");
  const { findEventOccurrenceDuplicates } = require("../lib/event-dedupe-occurrences");
  const base = {
    title: "Daily community classes", location: "Hall", organizer: "Arts Council",
    startDateTime: "2027-02-02T14:00:00-08:00", endDateTime: "2027-02-02T16:00:00-08:00",
    hasRecurrence: 1, recurrenceRule: { type: "weekly", byDay: ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] },
  };
  const [older, newer, different] = [
    { ...base, id: 1, startDateTime: "2026-10-01T14:00:00-07:00", endDateTime: "2026-10-01T16:00:00-07:00" },
    { ...base, id: 2, startDateTime: "2027-01-05T14:00:00-08:00", endDateTime: "2027-01-05T16:00:00-08:00" },
    { ...base, id: 3, startDateTime: "2027-01-05T18:00:00-08:00", endDateTime: "2027-01-05T20:00:00-08:00" },
  ];
  const expanded = new Set();
  let days = 0;
  const options = {
    timezone: "America/Los_Angeles", normalizeRowTimes: row => row,
    generateOccurrences: (row, from, to) => {
      expanded.add(row.id);
      days += Math.ceil((to - from + 1) / 86400000);
      return generateOccurrences(row, from, to);
    },
  };
  const result = await findEventOccurrenceDuplicates(base, [older, newer, different], options);
  assert.deepEqual(result.matches.map(match => match.id), [1, 2]);
  assert.deepEqual([...expanded], [undefined, 1], "the later session is provably disjoint");
  assert.equal(result.complete, true);
  const from = Date.parse("2027-01-16T12:00:00Z");
  const to = Date.parse("2028-02-19T22:00:00Z");
  assert.deepEqual(generateOccurrences(older, from, to), generateOccurrences(newer, from, to));

  const distinct = Array.from({ length: 100 }, (_, index) => ({
    ...newer, id: index + 20,
    startDateTime: require("luxon").DateTime.fromISO(newer.startDateTime, { setZone: true })
      .plus({ seconds: index }).toISO({ suppressMilliseconds: true }),
    endDateTime: new Date(Date.parse(newer.endDateTime) + index * 60000).toISOString().replace(".000Z", "+00:00"),
  }));
  const late = { ...base, id: 999, hasRecurrence: 0 };
  days = 0;
  const checks = await Promise.all([
    findEventOccurrenceDuplicates(base, [...distinct, late], options),
    findEventOccurrenceDuplicates(base, [...distinct, late], options),
  ]);
  assert.deepEqual(checks[0], checks[1]);
  assert.ok(days <= 2 * 6400, "weekly work is bounded independently per request");
  assert.ok(checks[0].matches.some(match => match.id === 20));
  assert.ok(checks[0].matches.some(match => match.id === 999), "other comparisons still retain matches");
  assert.ok(checks[0].matches.length < distinct.length);
  assert.equal(checks[0].complete, false);
});

test("shared daily starts preserve each duration across Pacific transitions and respect bounds", async () => {
  const { DateTime } = require("luxon");
  const { generateOccurrences } = require("../routes/events");
  const { findEventOccurrenceDuplicates } = require("../lib/event-dedupe-occurrences");
  const zone = "America/Los_Angeles";
  const rule = { type: "weekly", byDay: ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] };
  const base = {
    title: "Overnight Workshop", location: "Hall", organizer: "Arts Council",
    startDateTime: "2026-09-01T23:30:00-07:00", hasRecurrence: 1, recurrenceRule: rule,
  };
  const schedules = [3, 26, 48].map((hours, index) => ({
    ...base, id: index + 1,
    endDateTime: DateTime.fromISO(base.startDateTime, { zone }).plus({ hours }).toISO({ suppressMilliseconds: true }),
  }));
  const closed = { ...schedules[0], id: 91, recurrenceUntilDate: "2027-03-01" };
  for (const at of ["2027-03-13T23:30:00-08:00", "2027-11-06T23:30:00-07:00"]) {
    const point = Date.parse(at);
    assert.notEqual(DateTime.fromMillis(point, { zone }).offset, DateTime.fromMillis(point + 3 * 3600000, { zone }).offset);
    const standalone = { ...base, hasRecurrence: 0, startDateTime: at, endDateTime: at };
    for (const timezone of [zone, "UTC"]) {
      const expanded = new Set();
      const actual = await findEventOccurrenceDuplicates(standalone, [...schedules, closed], {
        timezone, normalizeRowTimes: row => row,
        generateOccurrences(row, from, to) {
          expanded.add(row.id);
          return generateOccurrences(row, from, to);
        },
      });
      assert.equal(actual.complete, true);
      assert.deepEqual(actual.matches.map(match => match.id), [1, 2, 3]);
      const expectedExpansions = timezone === zone ? [1] : [1, 2, 3];
      if (at.startsWith("2027-03")) expectedExpansions.push(91);
      assert.deepEqual([...expanded], expectedExpansions);
      for (const match of actual.matches) {
        const expected = generateOccurrences(schedules[match.id - 1], point, point + 1)
          .find(occurrence => occurrence.startDateTime === at);
        assert.equal(match.startDateTime, expected.startDateTime);
        assert.equal(match.endDateTime, expected.endDateTime);
      }
    }
  }

  const startDateTime = "2027-11-08T22:30:00-08:00";
  const endDateTime = "2027-11-09T01:30:00-08:00";
  const nonExact = { ...base, hasRecurrence: 0, startDateTime, endDateTime };
  const checked = await findEventOccurrenceDuplicates(nonExact, [schedules[0]], {
    timezone: zone, normalizeRowTimes: row => row, generateOccurrences,
  });
  assert.equal(checked.matches.length, 1, "the envelope retains legitimate non-exact overlap");
  assert.equal(checked.matches[0].endDateTime, "2027-11-09T02:30:00-08:00");
});

test("duration-only differences reuse one generated grid without changing order or pair limits", async () => {
  const { DateTime } = require("luxon");
  const { generateOccurrences } = require("../routes/events");
  const { findEventOccurrenceDuplicates } = require("../lib/event-dedupe-occurrences");
  const zone = "America/Los_Angeles";
  const iso = value => value.toISO({ suppressMilliseconds: true });
  const anchor = DateTime.fromISO("2027-02-02T14:00:00-08:00", { zone });
  const event = {
    title: "Daily Art Class", organizer: "Community Center", location: "Hall",
    startDateTime: iso(anchor), endDateTime: iso(anchor.plus({ hours: 2 })),
    hasRecurrence: 1, recurrenceRule: { type: "weekly", byDay: ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] },
  };
  const rows = Array.from({ length: 150 }, (_, index) => {
    const start = anchor.minus({ days: 30 + index });
    return { ...event, id: index + 1, startDateTime: iso(start), endDateTime: iso(start.plus({ minutes: 120 + index })) };
  });
  const expanded = new Set();
  const options = {
    timezone: zone, normalizeRowTimes: row => row,
    generateOccurrences(row, from, to) {
      expanded.add(row.id);
      return generateOccurrences(row, from, to);
    },
  };
  const ascending = await findEventOccurrenceDuplicates(event, rows.slice(0, 100), options);
  const descending = await findEventOccurrenceDuplicates(event, rows.slice(0, 100).reverse(), options);
  assert.equal(ascending.complete, true);
  assert.equal(descending.complete, true);
  assert.equal(ascending.matches.length, 100);
  assert.deepEqual(ascending.matches, descending.matches.slice().reverse());
  assert.equal(ascending.matches[0].startDateTime, "2028-02-03T14:00:00-08:00");
  assert.equal(ascending.matches[0].endDateTime, "2028-02-03T16:00:00-08:00");
  assert.equal(ascending.matches[99].endDateTime, "2028-02-03T17:39:00-08:00");
  assert.deepEqual([...expanded], [undefined, 1, 100]);
  expanded.clear();
  const disjoint = rows.slice(0, 100).map(row => ({
    ...row,
    startDateTime: iso(DateTime.fromISO(row.startDateTime, { zone }).plus({ hours: 6 })),
    endDateTime: iso(DateTime.fromISO(row.endDateTime, { zone }).plus({ hours: 6 })),
  }));
  const pruned = await findEventOccurrenceDuplicates(event, disjoint, options);
  assert.deepEqual(pruned, { matches: [], complete: true });
  assert.deepEqual([...expanded], [undefined], "provably disjoint candidates never reach generation");

  const capped = await findEventOccurrenceDuplicates(event, rows, options);
  assert.equal(capped.complete, false);
  assert.equal(capped.matches.length, 137, "reusing generation does not waive the logical pair cap");
});
