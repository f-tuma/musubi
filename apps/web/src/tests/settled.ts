/**
 * The element once it stands still: every animation that opens or closes it, or
 * a layer around it, has finished. A machine that is short of time may draw no
 * frame for seconds, and an opening layer stays transparent until the first one.
 */
export async function settled<T extends Element>(element: T): Promise<T> {
  const moving = document.getAnimations().filter(({ effect }) => effect instanceof KeyframeEffect
    && effect.target?.contains(element)
    && effect.getComputedTiming().endTime !== Infinity);
  await Promise.all(moving.map((animation) => animation.finished));
  return element;
}
