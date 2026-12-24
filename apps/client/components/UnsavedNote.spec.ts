import { expect, it, vi } from "vitest";
import { UnsavedNote } from "./UnsavedNote";

vi.mock("react-native", () => ({ Text: "Text" }));
vi.mock("@/constants/theme", () => ({ colors: {}, fonts: {} }));

it("names what is in the form, and gives the value of what is not", () => {
  const note = UnsavedNote({ fields: [
    { label: "Title", mine: "Dinner", name: "title" },
    { label: "Priority", mine: "High", name: "priority" },
  ] });
  expect(note.props.children).toBe("Not saved yet: Title, Priority: High");
});
