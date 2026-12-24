import { strict as assert } from "node:assert";
import test from "node:test";
import { prepareRecording, saveRecording } from "../src/lib/forms";

const card = { id: "coffee", name: "Coffee", duration: 10, icon: "coffee", color: "sage" };
const origin = { uid: "owner", projectId: "demo", card };
const now = Date.parse("2026-02-10T12:00:00Z");
const fields = { duration: "12", end: new Date(now), note: "Break" };

test("Only a retry of the same draft reuses the pending entry and write attempt.", () => {
  const first = prepareRecording(origin, fields, undefined, now);
  const retry = prepareRecording(origin, { ...fields, duration: " 12 " }, first, now + 500);
  assert.equal(first, retry);
  const reordered = { icon: card.icon, name: card.name, duration: card.duration, color: card.color, id: card.id };
  assert.equal(prepareRecording({ ...origin, card: reordered }, fields, first, now), first);
  const edit = prepareRecording(origin, { ...fields, note: "Quiet break" }, first, now + 500);
  assert.notEqual(edit.entry.id, first.entry.id);
  assert.notEqual(edit.attempt, first.attempt);
  const switched = prepareRecording({ ...origin, uid: "other" }, fields, first, now);
  assert.notEqual(switched.entry.id, first.entry.id);
});

test("An account or project change prevents any storage call, and a valid retry keeps the original attempt.", async () => {
  const candidate = prepareRecording(origin, fields, undefined, now);
  let writes = 0;
  const writer = {
    ...origin,
    async record(...args: unknown[]) {
      writes++;
      assert.deepEqual(args.slice(0, 2), [candidate.entry, undefined]);
      assert.equal(args[2], candidate.attempt);
      return { entry: candidate.entry, merged: false };
    },
  };
  assert.throws(() => saveRecording(candidate, { ...writer, uid: "other" }), /account changed/);
  assert.throws(() => saveRecording(candidate, { ...writer, projectId: "other" }), /account changed/);
  assert.equal(writes, 0);
  assert.equal((await saveRecording(candidate, writer)).entry, candidate.entry);
  assert.equal(writes, 1);
});

test("Editing preserves the original creation time and passes the source version to storage.", async () => {
  const original = prepareRecording(origin, fields, undefined, now);
  const previous = { record: original.entry, updateTime: "first" };
  const draft = prepareRecording({ ...origin, previous }, { ...fields, duration: "" }, original, now + 1);
  assert.deepEqual(draft.entry, { ...original.entry, start: null, duration: null });
  const rebased = prepareRecording(
    { ...origin, previous: { ...previous, updateTime: "next" } },
    { ...fields, duration: "" },
    draft,
    now + 2,
  );
  assert.notEqual(rebased.attempt, draft.attempt);
  await saveRecording(draft, {
    ...origin,
    async record(entry, version) {
      assert.equal(version, previous);
      return { entry, merged: false };
    },
  });
});

test("The form validates time, note length and duration without opening Raycast.", () => {
  for (const patch of [{ end: null }, { end: new Date(now + 1) }, { duration: "1441" }, { note: "a".repeat(501) }]) {
    assert.throws(() => prepareRecording(origin, { ...fields, ...patch }, undefined, now));
  }
});

test("Editing uses the recorded card snapshot even after the preset changes.", () => {
  const original = prepareRecording(origin, fields, undefined, now);
  const previous = { record: original.entry, updateTime: "first" };
  const changed = { ...card, name: "New name", color: "amber" };
  const draft = prepareRecording(
    { ...origin, card: changed, previous },
    { ...fields, note: "Edited" },
    undefined,
    now + 1,
  );
  assert.deepEqual(draft.entry, { ...original.entry, note: "Edited" });
});

test("A retry cannot bypass the strict end time check if the clock moves back.", () => {
  const draft = prepareRecording(origin, fields, undefined, now);
  assert.throws(() => prepareRecording(origin, fields, draft, now - 1), /future/);
});
