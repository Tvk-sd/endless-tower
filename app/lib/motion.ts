// Small motion helpers built on the Web Animations API.
// Motion rule for the app: stones have weight — they fall, settle, compress
// and get lifted. Calm tuning: small amplitudes, soft easings.

export const EASE_SETTLE = "cubic-bezier(0.22, 0.61, 0.36, 1)"
export const EASE_LIFT = "cubic-bezier(0.4, 0, 0.6, 1)"

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
  )
}

/** Run a one-off animation; a no-op (returns null) under reduced motion. */
export function animate(
  el: Element | null | undefined,
  keyframes: Keyframe[],
  options: KeyframeAnimationOptions
): Animation | null {
  if (!el || prefersReducedMotion() || typeof el.animate !== "function") return null
  return el.animate(keyframes, options)
}

/**
 * A landing stone presses the stones beneath it down for a moment.
 * `stones` is ordered top to bottom; the push fades with depth.
 */
export function rippleImpact(stones: Element[], delayMs: number) {
  stones.slice(0, 6).forEach((el, depth) => {
    const push = 4 * Math.pow(0.6, depth)
    animate(
      el,
      [
        { transform: "translateY(0)" },
        { transform: `translateY(${push.toFixed(2)}px)`, offset: 0.3 },
        { transform: "translateY(0)" },
      ],
      { duration: 560, delay: delayMs + depth * 45, easing: EASE_SETTLE }
    )
  })
}

/** A stone settling into place makes the stones resting on it shift slightly. */
export function nudgeAbove(stones: Element[]) {
  // `stones` is ordered nearest-first, moving up the tower
  stones.slice(0, 5).forEach((el, distance) => {
    const lift = 3 * Math.pow(0.6, distance)
    animate(
      el,
      [
        { transform: "translateY(0)" },
        { transform: `translateY(${-lift.toFixed(2)}px)`, offset: 0.35 },
        { transform: "translateY(0)" },
      ],
      { duration: 640, delay: 90 + distance * 60, easing: EASE_SETTLE }
    )
  })
}
