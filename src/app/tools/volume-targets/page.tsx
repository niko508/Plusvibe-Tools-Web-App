import { redirect } from "next/navigation";

// Volume Targets lives inside Sending Capacity now: the figures in its main
// table, the typing-in on its "Set targets" tab. The old address still works.
export default function VolumeTargetsPage() {
  redirect("/tools/sending-capacity?view=targets");
}
