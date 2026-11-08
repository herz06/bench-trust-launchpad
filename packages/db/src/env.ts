import { z } from "zod";

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
});

export type DbEnv = z.infer<typeof envSchema>;

export const env: DbEnv = envSchema.parse(process.env);
