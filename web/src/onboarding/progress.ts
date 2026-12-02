import { signal } from "@preact/signals";
import type { OnboardingJob } from "./OnboardingCard.tsx";

export const onboardingJob = signal<OnboardingJob | null>(null);
let refreshing = false, dirty = false;

async function refreshImportedLists() {
  dirty = true;
  if (refreshing) return;
  refreshing = true;
  try {
    const [{ loadRoles }, { ccSessions, refreshCcSessions }] = await Promise.all([import("../roles/store.ts"), import("../observe/store.ts")]);
    while (dirty) {
      dirty = false;
      await Promise.all([loadRoles(), ccSessions.value === null ? undefined : refreshCcSessions(true)]);
    }
  } finally { refreshing = false; }
}

export function receiveOnboardingJob(job: OnboardingJob) {
  const prev = onboardingJob.value;
  if (!job?.id || (prev?.updatedAt && job.updatedAt && prev.updatedAt > job.updatedAt)) return;
  if (prev?.id === job.id && prev.status === "done" && job.status === "running") return;
  onboardingJob.value = job;
  if (prev?.id !== job.id || prev.rolesCreated + prev.rolesExisting !== job.rolesCreated + job.rolesExisting ||
      (prev.status === "running" && job.status !== "running")) void refreshImportedLists();
}
