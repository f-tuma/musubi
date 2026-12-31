import assert from "node:assert/strict";
import { MUSUBI_CALENDAR_COLORS } from "@musubi/types";
import {
  assignCalendarShapes,
  calendarPigment,
  calendarTokens,
  nearestCalendarColor,
} from "./calendar-tokens";
import { contrastRatio } from "./contrast";

// One of the ten is always shown as itself, however it is written.
for (const { hex, name } of MUSUBI_CALENDAR_COLORS) {
  assert.equal(nearestCalendarColor(hex), name);
  assert.equal(nearestCalendarColor(hex.toLowerCase()), name);
  assert.equal(calendarPigment(hex).color, hex.toLowerCase());
  assert.equal(calendarTokens.light[name].flat, calendarTokens.dark[name].flat);
}

// Google's event and calendar colours, and four of the older Musubi ones: each has
// to land on the same family of colour, whatever its lightness.
const expected: Record<string, string> = {
  "#D50000": "coral", // tomato
  "#E67C73": "coral", // flamingo
  "#F6BF26": "sun", // banana
  "#33B679": "mint", // sage
  "#0B8043": "mint", // basil
  "#039BE5": "sky", // peacock
  "#3F51B5": "sky", // blueberry
  "#8E24AA": "orchid", // grape
  "#C0CA33": "lime", // avocado
  "#D81B60": "rose", // cherry blossom
  "#EF6C00": "coral", // pumpkin
  "#616161": "sand", // graphite
  "#B3A48A": "sand", // older Musubi: dune
  "#C8553D": "coral", // shu
  "#D4A574": "sand", // ochre
  "#7A8BA3": "sky", // indigo
};
const shown = Object.fromEntries(
  Object.keys(expected).map((stored) => [stored, nearestCalendarColor(stored)]),
);
assert.deepEqual(shown, expected);

// Apple writes the alpha too, and a broken value must still draw something.
assert.equal(nearestCalendarColor("#1BADF8FF"), nearestCalendarColor("#1BADF8"));
assert.equal(nearestCalendarColor("not a colour"), "sky");

// Whatever a provider sends, the text on the shown colour is readable.
for (let red = 0; red <= 255; red += 51) {
  for (let green = 0; green <= 255; green += 51) {
    for (let blue = 0; blue <= 255; blue += 51) {
      const { color, ink } = calendarPigment(`rgb(${red}, ${green}, ${blue})`);
      assert.ok(contrastRatio(ink, color) >= 4.5);
    }
  }
}

// Shapes are given out in the order of `CALENDAR_SHAPES`, but never the same one
// twice in a colour while another is free, however the provider wrote the colour.
const given = (calendars: Parameters<typeof assignCalendarShapes>[0]) =>
  Object.fromEntries(assignCalendarShapes(calendars));
assert.deepEqual(
  given(["#88BDFE", "#FE967D", "#1BADF8"].map((color, index) => ({ id: `${index}`, color }))),
  { 0: "circle", 1: "flower", 2: "sun" },
);
assert.deepEqual(
  given([
    { id: "chosen", color: "#88BDFE", shape: "circle" },
    ...["flower", "sun", "triangle", "square", "diamond"].map((shape) => ({
      id: shape, color: "#FE967D", shape: shape as "flower",
    })),
    { id: "same-colour", color: "#FE967D" },
    { id: "other-colour", color: "#1BADF8" },
  ]),
  { "same-colour": "circle", "other-colour": "flower" },
);

console.log("calendar colour self-check: OK");
