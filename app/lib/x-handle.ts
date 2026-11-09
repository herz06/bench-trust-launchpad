import { z } from "zod";

/** X handles: 1 to 15 letters, numbers or underscores. Stored lowercase without "@" (phase 1's x-handle.ts). */
export const xHandleSchema = z
  .string()
  .trim()
  .regex(
    /^@?[a-zA-Z0-9_]{1,15}$/,
    "X handles use 1 to 15 letters, numbers or underscores"
  )
  .transform((handle) => handle.replace(/^@/, "").toLowerCase());
