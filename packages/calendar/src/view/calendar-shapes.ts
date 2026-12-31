/** In the order they are given out. */
export const CALENDAR_SHAPES = ["circle", "flower", "sun", "triangle", "square", "diamond"] as const;

export type CalendarShape = (typeof CALENDAR_SHAPES)[number];

/**
 * A shape for each of the viewer's calendars. A chosen one stays; the others get
 * the next shape that no calendar of the same colour has, and of those the least
 * used, so up to six calendars all differ.
 *
 * Every device gets the same answer for the same calendars in any order, which
 * is why all of them must be passed, also those that are off. `color` is the
 * colour as shown, because two stored colours can show as one. A shape given out
 * here can change when a calendar is added or removed, until it is stored.
 */
export function assignShapes(
  calendars: readonly { id: string; color: string; shape?: CalendarShape | null; isDefault?: boolean | null }[],
): Map<string, CalendarShape> {
  const shapes = new Map<string, CalendarShape>();
  const used = new Map<string, number>();
  const count = (key: string) => used.get(key) ?? 0;
  const give = (id: string, color: string, shape: CalendarShape) => {
    shapes.set(id, shape);
    for (const key of [shape, `${shape} ${color.toLowerCase()}`]) used.set(key, count(key) + 1);
  };
  for (const { id, color, shape } of calendars) if (shape) give(id, color, shape);
  const rest = calendars.filter(calendar => !calendar.shape)
    .sort((a, b) => Number(!!b.isDefault) - Number(!!a.isDefault) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const { id, color } of rest) {
    const paired = (shape: CalendarShape) => count(`${shape} ${color.toLowerCase()}`);
    give(id, color, CALENDAR_SHAPES.reduce((best, shape) =>
      paired(shape) < paired(best) || (paired(shape) === paired(best) && count(shape) < count(best)) ? shape : best));
  }
  return shapes;
}
