import { z } from "zod";
import type { UiLocale } from "./language";

export const GuardSettingsSchema = z.object({
  silence: z.boolean(),
  quietMinutes: z.number().int().min(1).max(60),
  countdownSeconds: z.number().int().min(15).max(300),
  callDetection: z.boolean(),
  autoStop: z.boolean(),
  longReminder: z.boolean(),
  mini: z.boolean(),
});
export type GuardSettings = z.infer<typeof GuardSettingsSchema>;
export const guardDefaults: GuardSettings = {
  silence: true,
  quietMinutes: 5,
  countdownSeconds: 60,
  callDetection: false,
  autoStop: true,
  longReminder: true,
  mini: true,
};

export const GuardViewSchema = z.object({
  elapsed: z.number().int().nonnegative(),
  paused: z.boolean(),
  speechUnavailable: z.boolean().optional(),
  reminder: z.enum(["silence", "call", "long"]).optional(),
  remaining: z.number().int().min(0).max(300).optional(),
});
export type GuardView = z.infer<typeof GuardViewSchema>;
export type Reminder = NonNullable<GuardView["reminder"]>;
export type OverlayState = GuardView & { locale: UiLocale; mini: boolean };
export type OverlayAction = "pause" | "resume" | "stop" | "continue";
export type GuardControl =
  | { action: "shown"; reason: Reminder }
  | { action: OverlayAction | "unavailable" | "call-ended" | "call-resumed" };
