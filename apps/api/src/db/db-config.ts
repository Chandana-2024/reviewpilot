import { z } from "zod";

export const DatabaseConfigSchema = z
  .object({
    databaseUrl: z
      .string()
      .trim()
      .min(1, "DATABASE_URL is required")
      .refine((url) => {
        try {
          const parsed = new URL(url);
          return (
            parsed.protocol === "postgresql:" ||
            parsed.protocol === "postgres:"
          );
        } catch {
          return false;
        }
      }, "DATABASE_URL must be a valid postgresql:// or postgres:// URL")
  })
  .strict();

export type DatabaseConfig = z.infer<typeof DatabaseConfigSchema>;

/**
 * Redact username and password credentials from a PostgreSQL connection URL.
 */
export function redactDatabaseUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? "[REDACTED]" : "";
      parsed.password = parsed.password ? "[REDACTED]" : "";
      return parsed.toString();
    }
    return rawUrl;
  } catch {
    return rawUrl.replace(/\/\/[^@]+@/g, "//[REDACTED]@");
  }
}

export function validateDatabaseConfig(input: unknown): DatabaseConfig {
  const parsed = DatabaseConfigSchema.safeParse(input);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(
      `Invalid database configuration: ${redactDatabaseUrl(details)}`
    );
  }
  return parsed.data;
}

/**
 * Load PostgreSQL config from environment variables.
 * Returns `null` when DATABASE_URL is absent/empty, or throws a redacted error if invalid.
 */
export function loadDatabaseConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env
): DatabaseConfig | null {
  const rawUrl = env.DATABASE_URL?.trim();
  if (!rawUrl) {
    return null;
  }
  return validateDatabaseConfig({ databaseUrl: rawUrl });
}
