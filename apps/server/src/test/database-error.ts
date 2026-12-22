import { DrizzleQueryError } from "drizzle-orm/errors";
import postgres from "postgres";

/** The server's refusal as postgres-js raises it; its message and `detail` quote `content`. */
export function serverError(content: string, code: string, constraint?: string) {
  return new postgres.PostgresError({
    message: `refused (${content})`,
    severity: "ERROR",
    code,
    detail: `Key (text)=(${content}) already exists.`,
    ...(constraint !== undefined && { constraint_name: constraint }),
  });
}

/** Drizzle's wrapper around a {@link serverError}, whose message lists `params` too. */
export function failedStatement(
  params: string[],
  code: string,
  constraint?: string,
): DrizzleQueryError {
  return new DrizzleQueryError(
    'insert into "messages" ("text") values ($1)',
    params,
    serverError(params.join(","), code, constraint),
  );
}
