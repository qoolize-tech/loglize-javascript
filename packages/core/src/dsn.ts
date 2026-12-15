// DSN: https://<public_key>@<host>[/<path>]/<project_id> (PROTOCOL.md §1).

export interface Dsn {
  protocol: string;
  publicKey: string;
  host: string;
  port: string;
  path: string;
  projectId: string;
}

export function parseDsn(dsn: string): Dsn | undefined {
  const m = /^(https?):\/\/([^:@/]+)(?::[^@/]*)?@([^:/]+)(?::(\d+))?(\/.*)?$/.exec(dsn.trim());
  if (!m) return undefined;
  const [, protocol, publicKey, host, port = "", rest = ""] = m;
  const parts = rest.replace(/\/+$/, "").split("/");
  const projectId = parts.pop() ?? "";
  if (!projectId || !/^[\w-]+$/.test(projectId)) return undefined;
  return { protocol, publicKey, host, port, path: parts.filter(Boolean).join("/"), projectId };
}

export function dsnToString(d: Dsn): string {
  return `${d.protocol}://${d.publicKey}@${d.host}${d.port ? `:${d.port}` : ""}${d.path ? `/${d.path}` : ""}/${d.projectId}`;
}

/** The ingest base: https://host[:port][/path] */
export function ingestBase(d: Dsn): string {
  return `${d.protocol}://${d.host}${d.port ? `:${d.port}` : ""}${d.path ? `/${d.path}` : ""}`;
}

/** The envelope endpoint. */
export function envelopeEndpoint(d: Dsn): string {
  return `${ingestBase(d)}/api/${d.projectId}/envelope/`;
}

/** The X-Loglize-Auth header value. */
export function authHeader(d: Dsn, client: string): string {
  return `Loglize key=${d.publicKey}, version=1, client=${client}`;
}

/** The envelope endpoint with the key in the query string (browsers: beacons cannot carry headers). */
export function envelopeEndpointWithAuth(d: Dsn, client: string): string {
  return `${envelopeEndpoint(d)}?loglize_key=${encodeURIComponent(d.publicKey)}&loglize_version=1&loglize_client=${encodeURIComponent(client)}`;
}
