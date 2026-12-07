/** #795 review reproduction: body readiness does not render separately measured lazy rows. */
export function assistantWidthExpression(): string {
  return `(() => {
    // #795 review/#758: flat mode mounts skipped earlier assistants. At the live
    // tail measure the latest already-rendered assistant; never move reader intent.
    const assistant = [...document.querySelectorAll('[data-slot="assistant-message"]')]
      .reverse().find(el => el.checkVisibility({ contentVisibilityAuto: true }));
    return assistant ? assistant.getBoundingClientRect().width : null;
  })()`
}

/** Measure each card separately; scrolling separated cards together cannot render them all. */
export function messageClockExpression(selector: string): string {
  return `(() => {
    const card = document.querySelector(${JSON.stringify(selector)});
    const clock = card?.querySelector('[data-slot="message-time"]');
    if (!card || !clock) return null;
    // #795 review/#758: scrolling requests a future rendered frame. Observe each
    // measured node before scrolling/boxes and reject this task's skipped sample.
    const rendered = [card, clock].every(el => el.checkVisibility({ contentVisibilityAuto: true }));
    card.scrollIntoView({ block: 'center', inline: 'nearest' });
    if (!rendered) return null;
    const box = card.getBoundingClientRect(), time = clock.getBoundingClientRect();
    return { top: time.top - box.top, right: box.right - time.right,
      width: box.width, height: box.height, overflow: card.scrollWidth > card.clientWidth };
  })()`
}

/** The height of every pointer target in the agent message rows. A fold button's target is its
 *  `::after`, which covers the whole row (hearsay-tools/squawk#5093). */
export function messageRowTargetsExpression(card: string): string {
  return `[...document.querySelectorAll(${JSON.stringify(`${card} button, ${card} a`)})].map(el =>
    el.dataset.slot === 'conversation-body-toggle' ? parseFloat(getComputedStyle(el, '::after').height) : el.getBoundingClientRect().height)`
}

/** The least height a pointer target in a message row may have: 44 px on a touch screen or below
 *  768 px, 28 px with a mouse on a wider screen. */
export const messageRowTargetFloor = (viewportWidth: number): number => (viewportWidth < 768 ? 44 : 28)
