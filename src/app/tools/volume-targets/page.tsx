import type { Metadata } from "next";
import { Header } from "@/components/header";
import { VolumeTargetsTool } from "./tool";

export const metadata: Metadata = {
  title: "Volume Targets · Plusvibe Tools",
  description: "The emails a day each client should carry, and the mix of Google and Azure inboxes that takes.",
};

export default function VolumeTargetsPage() {
  return (
    <div className="min-h-screen">
      <Header back={{ href: "/", label: "All tools" }} />
      <main className="mx-auto max-w-6xl px-4 pb-24 sm:px-6">
        <div className="py-8">
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Volume Targets</h1>
          <p className="mt-2 max-w-2xl text-sm text-muted-foreground sm:text-base">
            The emails a day each client should carry, and what its leads are made of — so
            you can see how many Google and Azure inboxes each one needs.
          </p>
        </div>
        <VolumeTargetsTool />
      </main>
    </div>
  );
}
