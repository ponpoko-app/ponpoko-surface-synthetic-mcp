export type ReasoningEffort = "none" | "low" | "medium" | "high";
export const DEFAULT_MODEL = "syn:large:text";

export function stepDownReasoningEffort(current: ReasoningEffort): ReasoningEffort {
  if (current === "high" || current === "medium") return "low";
  return "none";
}

const EFFORT_RANK: Record<ReasoningEffort, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
};

export function stepUpReasoningEffort(
  current: ReasoningEffort,
  ceiling: ReasoningEffort = "medium",
): ReasoningEffort {
  if (EFFORT_RANK[current] >= EFFORT_RANK[ceiling]) return current;
  if (current === "none") return "low";
  if (current === "low") return "medium";
  return current;
}
