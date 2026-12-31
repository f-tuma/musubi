import { readFileSync } from "node:fs";
import type { CoreEvent, CoreTask } from "./core";

// Test data. The files are musubi-sync's own, unchanged; see README, "Fixtures".
const read = (path: string) => readFileSync(new URL(`../fixtures/${path}`, import.meta.url), "utf8");
/** The canonical document under a snapshot's header. */
const snapshot = (path: string) => JSON.parse(read(`${path}.snap`).split("\n---\n")[1]!);

export const google = {
  item: (kind: "events" | "tasks", name: string) => JSON.parse(read(`google/fixtures/${kind}/${name}.json`)),
  event: (name: string): CoreEvent => snapshot(`google/snapshots/codec_golden__${name}`),
  task: (name: string): CoreTask => snapshot(`google/snapshots/tasks_people_golden__tasks_${name}`),
};
export const ical = {
  body: (kind: "events" | "tasks", name: string) => read(`ical/fixtures/${kind}/${name}.ics`),
  event: (name: string): CoreEvent => snapshot(`ical/snapshots/codec_golden__events__${name}`),
  task: (name: string): CoreTask => snapshot(`ical/snapshots/codec_golden__tasks__${name}`),
};
