/**
 * Waits until nothing opens or closes the element or a layer around it; without
 * an element, until nothing on the page does. A machine that is short of time
 * may draw no frame for seconds, and an opening layer stays transparent until
 * the first one. An animation that is canceled may have been replaced, so the
 * ones that run by then are waited for as well.
 *
 * Browser tests send this function to the page: it uses nothing from outside itself.
 */
export async function standsStill(element?: Element | null): Promise<void> {
  let canceled: boolean;
  do {
    canceled = false;
    const moving = document.getAnimations().filter(({ effect, playState }) => playState !== "finished"
      && effect instanceof KeyframeEffect
      && (!element || effect.target?.contains(element))
      && effect.getComputedTiming().endTime !== Infinity);
    await Promise.all(moving.map((animation) => animation.finished.catch((error: unknown) => {
      if (!(error instanceof DOMException && error.name === "AbortError")) throw error;
      canceled = true;
    })));
  } while (canceled);
}

/** The element once it stands still. */
export async function settled<T extends Element>(element: T): Promise<T> {
  await standsStill(element);
  return element;
}
