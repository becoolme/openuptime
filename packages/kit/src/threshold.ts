/**
 * Sustained threshold state shared by alerts that wait for several readings in a row and need several readings
 * below the limit before recovering. `null` is an unknown reading: it neither clears a warning nor advances a streak.
 */
export interface ThresholdState {
  /** consecutive known readings at or above the limit */
  above: number;
  /** consecutive known readings below the limit */
  below: number;
  active: boolean;
}

export interface ThresholdRule {
  /** reading counts as high when it is at or above this value */
  threshold: number;
  /** consecutive high readings needed to become active */
  consecutive: number;
  /** consecutive low readings needed to clear an active warning */
  recovery: number;
}

export interface ThresholdChange {
  state: ThresholdState;
  /** the warning became active on this reading */
  triggered: boolean;
  /** an active warning cleared on this reading */
  recovered: boolean;
}

/** Advance one threshold state by one reading, capped so long streaks do not grow without bound. */
export function advanceThreshold(state: ThresholdState, value: number | null | undefined, rule: ThresholdRule): ThresholdChange {
  if (value == null || !Number.isFinite(value)) {
    return { state: { above: 0, below: 0, active: state.active }, triggered: false, recovered: false };
  }
  if (value >= rule.threshold) {
    const above = Math.min(rule.consecutive, state.above + 1);
    const triggered = !state.active && above >= rule.consecutive;
    return { state: { above, below: 0, active: state.active || triggered }, triggered, recovered: false };
  }
  const below = Math.min(rule.recovery, state.below + 1);
  const recovered = state.active && below >= rule.recovery;
  return { state: { above: 0, below, active: recovered ? false : state.active }, triggered: false, recovered };
}
