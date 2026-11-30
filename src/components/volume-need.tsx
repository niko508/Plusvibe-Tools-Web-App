import { deltaInWords, needInWords } from "@/lib/volume-targets/targets";

// How a client stands against its volume target, in the two places it is
// shown: Volume Targets and Sending Capacity.

/** Capacity against the target: short in red, over in the ordinary colour. */
export function Delta({ delta }: { delta: number }) {
  return <span className={delta < 0 ? "font-medium text-danger" : ""}>{deltaInWords(delta)}</span>;
}

/** Inboxes to add in the warning colour, spare ones muted. */
export function Need({ need }: { need: number }) {
  return <span className={need > 0 ? "font-medium text-warning" : "text-muted-foreground"}>{needInWords(need)}</span>;
}
