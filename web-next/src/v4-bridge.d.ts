import type { ComponentType } from "react";

export const V4App: ComponentType;
export function escBack(): boolean;
export function loadEnglishDictionary(): Promise<Record<string, string>>;
export const lang: "zh" | "en";
export function navigateToPath(path: string, opts?: { replace?: boolean; via?: string; fresh?: boolean }): boolean;
export const route: { readonly value: { tab: string; item: string | null } };
export function applySkinBoot(doc?: Document): void;
export function startLive(): void;
