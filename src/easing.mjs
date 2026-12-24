// The browser pointer moves along this curve, and the rendered cursor is drawn along the same one.
export function easeOutCubic(progress) {
  return 1 - (1 - progress) ** 3
}

// A drag eases in as well as out so the pointer doesn't jump ahead of the held item.
export function easePoint(from, to, progress, drag = false) {
  const eased = drag ? progress ** 2 * (3 - 2 * progress) : easeOutCubic(progress)
  return { x: from.x + (to.x - from.x) * eased, y: from.y + (to.y - from.y) * eased }
}

// Use the same curves for the rendered cursor.
export function easeExpression(progress, drag) {
  return drag ? `(pow(${progress},2)*(3-2*${progress}))` : `(1-pow(1-${progress},3))`
}
