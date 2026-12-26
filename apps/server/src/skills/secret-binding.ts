import { z } from "zod";

/**
 * A secret's binding: the destination it is for, and the place in a request
 * where the egress proxy puts its value (design/skills.md → Egress proxy →
 * Substitution). The manifest declares it and the proxy reads it back.
 */

/** Where the value goes in a template. */
export const VALUE_SLOT = "{{value}}";

/** Headers that belong to a connection or its routing, which the client and the proxy set between them. */
export const CONNECTION_HEADERS = [
  "connection",
  "content-length",
  "expect",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
] as const;

const UNBINDABLE_HEADERS: ReadonlySet<string> = new Set(["host", ...CONNECTION_HEADERS]);

/** One segment's literal text, in the characters a URL parser leaves as they are; `*` is the wildcard. */
const LITERAL = "(?:[A-Za-z0-9._~!$&'()+,;=:@-]|%[0-9A-Fa-f]{2})*";
const SEGMENT = `/(?:\\*|${LITERAL})`;
const LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";

/** A URL parser resolves these away, so no request's path holds one. */
function hasDotSegment(path: string): boolean {
  return path.split("/").some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment));
}
const NO_DOT_SEGMENT = "must have no '.' or '..' segment";

const DestinationSchema = z
  .string()
  // An approval message lists each one.
  .max(200)
  .regex(
    new RegExp(`^https://${LABEL}(?:\\.${LABEL})+(?::[1-9][0-9]{0,4})?(?:${SEGMENT})*$`),
    "must be https://host, optionally with :port and a path whose segments are literal or '*'",
  )
  .refine((destination) => URL.canParse(destination), "must be a URL, its port at most 65535")
  .refine((destination) => !hasDotSegment(destination), NO_DOT_SEGMENT)
  .describe(
    "The only destination the value is sent to: https, one exact host, and optionally a path. " +
      "`*` stands for one path segment, or as the last one for the rest of the path.",
  );

const HeaderTemplateSchema = z
  .string()
  .max(1_000)
  .regex(
    // Printable ASCII without braces, but for the one slot.
    /^[A-Za-z0-9!#$%&'*+.^_`|~-]+: *[ -z|~]*\{\{value\}\}[ -z|~]*$/,
    "must be 'Name: text' with {{value}} in the text once",
  )
  .refine((header) => !UNBINDABLE_HEADERS.has(parseHeaderTemplate(header).name), {
    message: "must not be a header of the connection's own",
  })
  .describe("The whole header the skill sends, as in `Authorization: Bearer {{value}}`.");

/** A binding that names its place, which the proxy enforces. */
export const PlacedBindingSchema = z.discriminatedUnion("location", [
  z.strictObject({
    destination: DestinationSchema,
    location: z.literal("header"),
    header: HeaderTemplateSchema,
  }),
  z.strictObject({
    destination: DestinationSchema,
    location: z.literal("query"),
    query: z
      .string()
      .max(200)
      .regex(/^[^\s&=#+%]+$/, "must be a parameter's name")
      .describe("The query parameter whose whole value it is."),
  }),
  z.strictObject({
    destination: DestinationSchema,
    location: z.literal("path"),
    path: z
      .string()
      .max(1_000)
      .regex(
        new RegExp(`^(?:${SEGMENT})*/${LITERAL}\\{\\{value\\}\\}${LITERAL}(?:${SEGMENT})*$`),
        "must be a path with {{value}} in one segment, the others literal or '*'",
      )
      .refine((path) => !hasDotSegment(path), NO_DOT_SEGMENT)
      .describe("The path the skill requests, as in `/bot{{value}}/*`."),
  }),
]);
export type PlacedBinding = Readonly<z.infer<typeof PlacedBindingSchema>>;

/**
 * A binding that names no place, whose secret is raw: the skill gets its value.
 * One with a `header:` template is enforced as that header where the template
 * and the destination are ones `PlacedBindingSchema` takes.
 */
const UnplacedBindingSchema = z.object({
  destination: z.string().min(1),
  substitute: z.union([z.literal("url"), z.string().startsWith("header:")]).optional(),
  // A place without its `location` is a mistake, not a raw secret.
  location: z.never().optional(),
  header: z.never().optional(),
  query: z.never().optional(),
  path: z.never().optional(),
  // Not built: raw, the skill would get the refresh token the exchange is to keep from it.
  exchange: z.never().optional(),
});

/** Manifest-declared secret: its name, raw, or an object that may bind it. */
export const SkillSecretSchema = z.union([
  z.string().min(1),
  z.object({
    name: z.string().min(1),
    binding: z.union([PlacedBindingSchema, UnplacedBindingSchema]).optional(),
  }),
]);
export type SkillSecret = z.infer<typeof SkillSecretSchema>;

/** A secret the proxy fills in, so that the skill holds a placeholder. */
export const BoundSecretSchema = z.object({
  name: z.string().min(1),
  binding: PlacedBindingSchema,
});
export interface BoundSecret {
  readonly name: string;
  readonly binding: PlacedBinding;
}

export function secretName(secret: SkillSecret): string {
  return typeof secret === "string" ? secret : secret.name;
}

/** The secrets of a manifest whose binding the proxy enforces; any other is raw. */
export function boundSecrets(secrets: ReadonlyArray<SkillSecret>): BoundSecret[] {
  return secrets.flatMap((secret) => {
    if (typeof secret === "string" || secret.binding === undefined) return [];
    const binding = placedBinding(secret.binding);
    return binding === null ? [] : [{ name: secret.name, binding }];
  });
}

function placedBinding(
  binding: NonNullable<Exclude<SkillSecret, string>["binding"]>,
): PlacedBinding | null {
  if (binding.location !== undefined) return binding;
  const { destination, substitute } = binding;
  if (!substitute?.startsWith("header:")) return null;
  const header = substitute.slice("header:".length).trim();
  const placed = PlacedBindingSchema.safeParse({ destination, location: "header", header });
  return placed.success ? placed.data : null;
}

/** A header template's name, in lower case, and its value. */
export function parseHeaderTemplate(header: string): { name: string; value: string } {
  const colon = header.indexOf(":");
  return { name: header.slice(0, colon).toLowerCase(), value: header.slice(colon + 1).trim() };
}
