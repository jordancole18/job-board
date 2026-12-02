// =============================================================================
// Association Careers — Admin MCP server (Model Context Protocol over HTTP)
// -----------------------------------------------------------------------------
// A remote, hosted MCP endpoint that lets an admin manage job postings from
// ChatGPT or Claude (both support remote "connectors" over Streamable HTTP).
//
// Transport : Streamable HTTP, stateless. One endpoint, JSON-RPC 2.0 over POST.
// Auth      : a single shared admin bearer token (MCP_ADMIN_TOKEN). The server
//             then acts with the service-role key, so it has full admin rights.
//             Because the token is NOT a Supabase JWT, deploy this function with
//             --no-verify-jwt (see supabase/functions/admin-mcp/README.md).
// Scope     : list/get/create/update jobs, status, featured, tags, delete.
//
// Keep this endpoint secret-gated: anyone with the token can edit live postings.
// =============================================================================

import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const MCP_ADMIN_TOKEN = Deno.env.get("MCP_ADMIN_TOKEN");

const SERVER_INFO = { name: "association-careers-admin", version: "1.0.0" };
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-api-key, x-auth-token, x-admin-token, x-client-info, apikey, content-type, mcp-session-id, mcp-protocol-version",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Expose-Headers": "mcp-session-id",
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function httpJson(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

// Constant-time-ish token comparison to avoid trivial timing leaks.
function tokensMatch(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// The admin token may arrive two ways:
//   1. A header — Authorization: Bearer <token>, or x-api-key / x-auth-token
//      (auto-allowed by Claude.ai custom connectors) / x-admin-token.
//   2. A trailing URL path segment — .../admin-mcp/<token>. This is for
//      clients (e.g. Claude.ai web without the request-header beta) that can
//      only take a bare URL with "No sign-in"; the URL itself carries the key.
// Header wins if both are present. Use a URL-safe token (no "/") for path use.
function extractToken(req: Request): string | null {
  const auth = req.headers.get("authorization") || "";
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (m) return m[1].trim();
  for (const name of ["x-api-key", "x-auth-token", "x-admin-token"]) {
    const v = req.headers.get(name);
    if (v) return v.trim();
  }
  const marker = "/admin-mcp/";
  const path = new URL(req.url).pathname;
  const i = path.indexOf(marker);
  if (i !== -1) {
    const seg = path.slice(i + marker.length).split("/")[0];
    if (seg) {
      try { return decodeURIComponent(seg).trim(); } catch { return seg.trim(); }
    }
  }
  return null;
}

// JSON-RPC result / error envelopes
function rpcResult(id: unknown, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}
function rpcError(id: unknown, code: number, message: string, data?: unknown) {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } };
}

// A tools/call success: data serialized as text content.
function toolOk(data: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}
// A tools/call failure: isError flag so the model sees it as a tool error.
function toolErr(message: string) {
  return { content: [{ type: "text", text: message }], isError: true };
}

// ---------------------------------------------------------------------------
// Geocoding (ported from the frontend so admin-created jobs get lat/lng)
// ---------------------------------------------------------------------------

const STATE_ABBREVS: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA",
  colorado: "CO", connecticut: "CT", delaware: "DE", florida: "FL", georgia: "GA",
  hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA",
  kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD",
  massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS", missouri: "MO",
  montana: "MT", nebraska: "NE", nevada: "NV", "new hampshire": "NH", "new jersey": "NJ",
  "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND",
  ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA", "rhode island": "RI",
  "south carolina": "SC", "south dakota": "SD", tennessee: "TN", texas: "TX",
  utah: "UT", vermont: "VT", virginia: "VA", washington: "WA", "west virginia": "WV",
  wisconsin: "WI", wyoming: "WY", "district of columbia": "DC",
};

function normalizeState(input: string): string {
  const lower = input.trim().toLowerCase();
  if (Object.values(STATE_ABBREVS).map((v) => v.toLowerCase()).includes(lower)) {
    return input.trim().toUpperCase();
  }
  return STATE_ABBREVS[lower] || input.trim();
}

// Geocode city + state to coordinates. US-only board.
// Nominatim (what the web app uses) returns the best results but 403s
// datacenter IPs like the edge runtime's, so it's only a best-effort first
// try; the reliable server-side path is Open-Meteo's keyless geocoding API,
// which answers from the edge and lets us disambiguate same-named cities by
// state (e.g. Austin TX vs Austin MN).
async function geocode(city: string, state: string): Promise<{ lat: number; lng: number } | null> {
  const wantState = normalizeState(state).toUpperCase();

  // 1. Nominatim — best quality when the IP isn't blocked.
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(`${city}, ${state}, United States`)}&limit=1`,
      { headers: { "User-Agent": "AssociationCareersAdminMCP/1.0" } },
    );
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) {
        const lat = parseFloat(data[0].lat), lng = parseFloat(data[0].lon);
        if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
      }
    }
  } catch { /* fall through */ }

  // 2. Open-Meteo geocoding — keyless, works from the edge runtime.
  try {
    const res = await fetch(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=10&language=en&format=json`,
      { headers: { "User-Agent": "AssociationCareersAdminMCP/1.0" } },
    );
    if (res.ok) {
      const j = await res.json();
      // deno-lint-ignore no-explicit-any
      const us = (Array.isArray(j?.results) ? j.results : []).filter((r: any) => r.country_code === "US");
      // deno-lint-ignore no-explicit-any
      const pick = us.find((r: any) => r.admin1 && normalizeState(String(r.admin1)).toUpperCase() === wantState) || us[0];
      if (pick && Number.isFinite(pick.latitude) && Number.isFinite(pick.longitude)) {
        return { lat: pick.latitude, lng: pick.longitude };
      }
    }
  } catch { /* give up */ }

  return null;
}

// ---------------------------------------------------------------------------
// Domain constants mirroring the DB check constraints
// ---------------------------------------------------------------------------

const JOB_TYPES = ["full-time", "part-time", "contract"] as const;
const WORK_ARRANGEMENTS = ["on-site", "remote", "hybrid"] as const;
const JOB_STATUSES = ["active", "inactive", "filled"] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Columns safe to return to the model for a job row.
const JOB_SELECT = "id, employer_id, company_name, title, description, requirements, " +
  "salary, job_type, work_arrangement, status, is_featured, address, city, state, " +
  "lat, lng, created_at";

// Look up the default admin account to attribute admin-created jobs to and to
// use as the default posting company name. Cached per request.
async function getDefaultAdmin(db: SupabaseClient): Promise<{ user_id: string; company_name: string } | null> {
  const { data } = await db
    .from("employers")
    .select("user_id, company_name")
    .eq("is_admin", true)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  return data ?? null;
}

// Resolve a mixed list of tag ids / tag names to tag ids. Throws with a helpful
// message listing valid tags when a name can't be matched.
async function resolveTagIds(db: SupabaseClient, tags: string[]): Promise<string[]> {
  const { data: allTags, error } = await db.from("tags").select("id, name");
  if (error) throw new Error(`Could not load tags: ${error.message}`);
  const byId = new Map((allTags ?? []).map((t) => [t.id as string, t.id as string]));
  const byName = new Map((allTags ?? []).map((t) => [(t.name as string).toLowerCase(), t.id as string]));
  const resolved: string[] = [];
  const unknown: string[] = [];
  for (const raw of tags) {
    const value = String(raw).trim();
    if (UUID_RE.test(value) && byId.has(value)) resolved.push(value);
    else if (byName.has(value.toLowerCase())) resolved.push(byName.get(value.toLowerCase())!);
    else unknown.push(value);
  }
  if (unknown.length) {
    const valid = (allTags ?? []).map((t) => t.name).join(", ");
    throw new Error(`Unknown tag(s): ${unknown.join(", ")}. Valid tags: ${valid}`);
  }
  return [...new Set(resolved)];
}

async function attachTags(db: SupabaseClient, jobId: string): Promise<string[]> {
  const { data } = await db
    .from("job_tags")
    .select("tags(name)")
    .eq("job_id", jobId);
  // deno-lint-ignore no-explicit-any
  return (data ?? []).map((r: any) => r.tags?.name).filter(Boolean);
}

// ---------------------------------------------------------------------------
// Tool definitions (advertised to the client)
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: "list_jobs",
    description:
      "List job postings on Association Careers, newest first. Optionally filter by status " +
      "(active/inactive/filled) or a text search across title and company name.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: [...JOB_STATUSES], description: "Filter by posting status." },
        search: { type: "string", description: "Case-insensitive match on title or company name." },
        featured_only: { type: "boolean", description: "Only return featured postings." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Max rows (default 50)." },
      },
    },
  },
  {
    name: "get_job",
    description: "Get the full detail of a single job posting, including its tags, by job id.",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "string", description: "The job's UUID." } },
      required: ["job_id"],
    },
  },
  {
    name: "create_job",
    description:
      "Create a new job posting. The location is geocoded from city + state automatically. " +
      "If company_name is omitted it defaults to the admin account's company name. " +
      "Status defaults to 'active'.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        description: { type: "string" },
        requirements: { type: "string" },
        salary: { type: "string", description: "Free text, e.g. '$80,000 - $95,000' or 'DOE'." },
        job_type: { type: "string", enum: [...JOB_TYPES] },
        work_arrangement: { type: "string", enum: [...WORK_ARRANGEMENTS] },
        city: { type: "string" },
        state: { type: "string", description: "Full name or 2-letter abbreviation." },
        address: { type: "string", description: "Optional street address." },
        company_name: { type: "string", description: "Optional. Defaults to the admin company name." },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Optional tag names (e.g. 'Marketing') or tag UUIDs.",
        },
        status: { type: "string", enum: [...JOB_STATUSES], description: "Defaults to 'active'." },
        featured: { type: "boolean", description: "Defaults to false." },
      },
      required: ["title", "description", "requirements", "salary", "job_type", "work_arrangement", "city", "state"],
    },
  },
  {
    name: "update_job",
    description:
      "Update fields on an existing job posting. Only supplied fields change. If city or state " +
      "is changed the location is re-geocoded.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        requirements: { type: "string" },
        salary: { type: "string" },
        job_type: { type: "string", enum: [...JOB_TYPES] },
        work_arrangement: { type: "string", enum: [...WORK_ARRANGEMENTS] },
        city: { type: "string" },
        state: { type: "string" },
        address: { type: "string" },
        company_name: { type: "string" },
      },
      required: ["job_id"],
    },
  },
  {
    name: "set_job_status",
    description: "Set a posting's status to active, inactive, or filled.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        status: { type: "string", enum: [...JOB_STATUSES] },
      },
      required: ["job_id", "status"],
    },
  },
  {
    name: "set_job_featured",
    description: "Feature or unfeature a posting (featured jobs surface on the homepage).",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        featured: { type: "boolean" },
      },
      required: ["job_id", "featured"],
    },
  },
  {
    name: "set_job_tags",
    description:
      "Replace the full set of tags on a posting. Pass tag names or UUIDs; an empty array clears all tags.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["job_id", "tags"],
    },
  },
  {
    name: "list_tags",
    description: "List all available job category tags (id, name, color).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "delete_job",
    description:
      "Permanently delete a job posting and its tag links. This cannot be undone — prefer " +
      "set_job_status 'inactive' or 'filled' unless the poster truly wants it removed.",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "string" } },
      required: ["job_id"],
    },
  },
];

// MCP tool behavior hints. Well-behaved clients (e.g. Claude) use these to
// decide what to confirm — notably destructiveHint gates delete_job behind a
// user confirmation, which blunts any "instructions" smuggled into a job's
// employer-supplied text that a read tool surfaces to the model.
const TOOL_ANNOTATIONS: Record<string, Record<string, boolean>> = {
  list_jobs: { readOnlyHint: true },
  get_job: { readOnlyHint: true },
  list_tags: { readOnlyHint: true },
  create_job: { readOnlyHint: false, destructiveHint: false },
  update_job: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  set_job_status: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  set_job_featured: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  set_job_tags: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  delete_job: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
};

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

type Args = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

async function callTool(db: SupabaseClient, name: string, args: Args) {
  switch (name) {
    case "list_jobs": {
      // Lean column set for the bulk list: omit the long free-text fields
      // (description, requirements) so employer-supplied prose isn't dumped
      // into the model in bulk. Use get_job for full detail.
      let q = db.from("jobs")
        .select("id, company_name, title, salary, job_type, work_arrangement, status, is_featured, city, state, created_at")
        .order("created_at", { ascending: false });
      if (str(args.status)) q = q.eq("status", args.status);
      if (args.featured_only === true) q = q.eq("is_featured", true);
      if (str(args.search)) {
        const s = String(args.search).replace(/[%,]/g, " ").trim();
        q = q.or(`title.ilike.%${s}%,company_name.ilike.%${s}%`);
      }
      const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200);
      q = q.limit(limit);
      const { data, error } = await q;
      if (error) return toolErr(error.message);
      return toolOk({ count: data?.length ?? 0, jobs: data });
    }

    case "get_job": {
      const jobId = str(args.job_id);
      if (!jobId) return toolErr("job_id is required.");
      const { data, error } = await db.from("jobs").select(JOB_SELECT).eq("id", jobId).maybeSingle();
      if (error) return toolErr(error.message);
      if (!data) return toolErr(`No job found with id ${jobId}.`);
      return toolOk({ ...(data as unknown as Record<string, unknown>), tags: await attachTags(db, jobId) });
    }

    case "create_job": {
      const required = ["title", "description", "requirements", "salary", "job_type", "work_arrangement", "city", "state"];
      const missing = required.filter((k) => !str(args[k]) || !String(args[k]).trim());
      if (missing.length) return toolErr(`Missing required field(s): ${missing.join(", ")}.`);
      if (!JOB_TYPES.includes(args.job_type as typeof JOB_TYPES[number]))
        return toolErr(`job_type must be one of: ${JOB_TYPES.join(", ")}.`);
      if (!WORK_ARRANGEMENTS.includes(args.work_arrangement as typeof WORK_ARRANGEMENTS[number]))
        return toolErr(`work_arrangement must be one of: ${WORK_ARRANGEMENTS.join(", ")}.`);

      const state = normalizeState(String(args.state));
      const geo = await geocode(String(args.city), state);
      if (!geo) return toolErr(`Could not geocode "${args.city}, ${state}". Check the city and state spelling.`);

      // Resolve tags first so we fail before inserting the job if a tag is bad.
      let tagIds: string[] = [];
      if (Array.isArray(args.tags) && args.tags.length) {
        try { tagIds = await resolveTagIds(db, args.tags as string[]); }
        catch (e) { return toolErr((e as Error).message); }
      }

      const admin = await getDefaultAdmin(db);
      const companyName = str(args.company_name)?.trim() || admin?.company_name;
      if (!companyName) return toolErr("No company_name provided and no admin account found to default from.");

      const status = str(args.status) && JOB_STATUSES.includes(args.status as typeof JOB_STATUSES[number])
        ? args.status : "active";

      const { data: job, error } = await db.from("jobs").insert({
        employer_id: admin?.user_id ?? null,
        company_name: companyName,
        title: String(args.title).trim(),
        description: String(args.description).trim(),
        requirements: String(args.requirements).trim(),
        salary: String(args.salary).trim(),
        job_type: args.job_type,
        work_arrangement: args.work_arrangement,
        address: str(args.address)?.trim() || null,
        city: String(args.city).trim(),
        state,
        lat: geo.lat,
        lng: geo.lng,
        status,
        is_featured: args.featured === true,
      }).select(JOB_SELECT).single();

      if (error || !job) return toolErr(error?.message || "Failed to create job.");
      const jobRow = job as unknown as Record<string, unknown>;
      const newId = jobRow.id as string;

      if (tagIds.length) {
        const { error: tagErr } = await db.from("job_tags")
          .insert(tagIds.map((tag_id) => ({ job_id: newId, tag_id })));
        if (tagErr) return toolOk({ ...jobRow, tags: [], warning: `Job created but tagging failed: ${tagErr.message}` });
      }
      return toolOk({ created: true, ...jobRow, tags: await attachTags(db, newId) });
    }

    case "update_job": {
      const jobId = str(args.job_id);
      if (!jobId) return toolErr("job_id is required.");
      const { data: current, error: fetchErr } = await db.from("jobs")
        .select("city, state").eq("id", jobId).maybeSingle();
      if (fetchErr) return toolErr(fetchErr.message);
      if (!current) return toolErr(`No job found with id ${jobId}.`);

      const patch: Record<string, unknown> = {};
      for (const f of ["title", "description", "requirements", "salary", "company_name", "address"]) {
        if (str(args[f]) !== undefined) patch[f] = String(args[f]).trim();
      }
      if (str(args.job_type) !== undefined) {
        if (!JOB_TYPES.includes(args.job_type as typeof JOB_TYPES[number]))
          return toolErr(`job_type must be one of: ${JOB_TYPES.join(", ")}.`);
        patch.job_type = args.job_type;
      }
      if (str(args.work_arrangement) !== undefined) {
        if (!WORK_ARRANGEMENTS.includes(args.work_arrangement as typeof WORK_ARRANGEMENTS[number]))
          return toolErr(`work_arrangement must be one of: ${WORK_ARRANGEMENTS.join(", ")}.`);
        patch.work_arrangement = args.work_arrangement;
      }
      // Re-geocode if the location changed.
      if (str(args.city) !== undefined || str(args.state) !== undefined) {
        const city = str(args.city)?.trim() || current.city;
        const state = normalizeState(str(args.state)?.trim() || current.state);
        const geo = await geocode(city, state);
        if (!geo) return toolErr(`Could not geocode "${city}, ${state}".`);
        patch.city = city;
        patch.state = state;
        patch.lat = geo.lat;
        patch.lng = geo.lng;
      }
      if (Object.keys(patch).length === 0) return toolErr("No updatable fields were provided.");

      const { data, error } = await db.from("jobs").update(patch).eq("id", jobId).select(JOB_SELECT).single();
      if (error) return toolErr(error.message);
      return toolOk({ updated: true, ...(data as unknown as Record<string, unknown>) });
    }

    case "set_job_status": {
      const jobId = str(args.job_id);
      const status = str(args.status);
      if (!jobId || !status) return toolErr("job_id and status are required.");
      if (!JOB_STATUSES.includes(status as typeof JOB_STATUSES[number]))
        return toolErr(`status must be one of: ${JOB_STATUSES.join(", ")}.`);
      const { data, error } = await db.from("jobs").update({ status }).eq("id", jobId).select("id, title, status").single();
      if (error) return toolErr(error.message);
      return toolOk({ updated: true, ...data });
    }

    case "set_job_featured": {
      const jobId = str(args.job_id);
      if (!jobId) return toolErr("job_id is required.");
      if (typeof args.featured !== "boolean") return toolErr("featured must be true or false.");
      const { data, error } = await db.from("jobs").update({ is_featured: args.featured })
        .eq("id", jobId).select("id, title, is_featured").single();
      if (error) return toolErr(error.message);
      return toolOk({ updated: true, ...data });
    }

    case "set_job_tags": {
      const jobId = str(args.job_id);
      if (!jobId) return toolErr("job_id is required.");
      if (!Array.isArray(args.tags)) return toolErr("tags must be an array (empty array clears all tags).");
      let tagIds: string[];
      try { tagIds = args.tags.length ? await resolveTagIds(db, args.tags as string[]) : []; }
      catch (e) { return toolErr((e as Error).message); }
      const { error: delErr } = await db.from("job_tags").delete().eq("job_id", jobId);
      if (delErr) return toolErr(delErr.message);
      if (tagIds.length) {
        const { error: insErr } = await db.from("job_tags").insert(tagIds.map((tag_id) => ({ job_id: jobId, tag_id })));
        if (insErr) return toolErr(insErr.message);
      }
      return toolOk({ updated: true, job_id: jobId, tags: await attachTags(db, jobId) });
    }

    case "list_tags": {
      const { data, error } = await db.from("tags").select("id, name, color").order("name");
      if (error) return toolErr(error.message);
      return toolOk({ count: data?.length ?? 0, tags: data });
    }

    case "delete_job": {
      const jobId = str(args.job_id);
      if (!jobId) return toolErr("job_id is required.");
      const { data: existing } = await db.from("jobs").select("id, title").eq("id", jobId).maybeSingle();
      if (!existing) return toolErr(`No job found with id ${jobId}.`);
      const { error } = await db.from("jobs").delete().eq("id", jobId);
      if (error) return toolErr(error.message);
      return toolOk({ deleted: true, id: jobId, title: existing.title });
    }

    default:
      return toolErr(`Unknown tool: ${name}`);
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC / MCP dispatch
// ---------------------------------------------------------------------------

async function handleRpc(db: SupabaseClient, msg: Record<string, unknown>, authed: boolean) {
  const { id, method, params } = msg as { id?: unknown; method?: string; params?: Args };

  // Notifications (no id) get no response body.
  if (id === undefined || id === null) {
    return null;
  }

  switch (method) {
    case "initialize": {
      const requested = (params as Args)?.protocolVersion;
      return rpcResult(id, {
        protocolVersion: typeof requested === "string" ? requested : DEFAULT_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, {
        tools: TOOLS.map((t) => ({ ...t, annotations: TOOL_ANNOTATIONS[t.name] ?? {} })),
      });
    case "tools/call": {
      // Auth is enforced here, not on the whole request, so an unauthenticated
      // client can still initialize and list tools during connector setup.
      if (!authed) {
        return rpcError(id, -32001, "Unauthorized: supply the admin token (x-api-key / x-auth-token header, or Authorization: Bearer).");
      }
      const p = (params ?? {}) as Args;
      const name = str(p.name);
      if (!name) return rpcError(id, -32602, "Missing tool name.");
      const args = (p.arguments as Args) ?? {};
      try {
        const result = await callTool(db, name, args);
        return rpcResult(id, result);
      } catch (e) {
        // Surface unexpected errors as a tool error, not a transport error.
        return rpcResult(id, toolErr(`Tool "${name}" failed: ${(e as Error).message}`));
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

// ---------------------------------------------------------------------------
// HTTP entrypoint (Streamable HTTP, stateless)
// ---------------------------------------------------------------------------

// Wrap one or more JSON-RPC responses as a Server-Sent Events stream — the
// form Streamable-HTTP clients expect when they send `Accept: text/event-stream`.
function sse(responses: unknown[]) {
  const body = responses.map((r) => `event: message\ndata: ${JSON.stringify(r)}\n\n`).join("");
  return new Response(body, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
    },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  // We don't push server-initiated events; the GET SSE stream is unused.
  if (req.method === "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: CORS_HEADERS });
  }

  if (!MCP_ADMIN_TOKEN) {
    console.error("MCP_ADMIN_TOKEN is not configured.");
    return httpJson(rpcError(null, -32000, "Server not configured."), 500);
  }

  // Authentication is evaluated here but enforced per-method (only tools/call
  // requires it). This lets connector setup probes initialize/list tools
  // without a token, which several clients do before the auth step.
  const provided = extractToken(req);
  const authed = !!provided && tokensMatch(provided, MCP_ADMIN_TOKEN);

  let payload: unknown;
  try {
    payload = await req.json();
  } catch {
    return httpJson(rpcError(null, -32700, "Parse error."), 400);
  }

  const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const wantsSse = (req.headers.get("accept") || "").includes("text/event-stream");

  const messages = Array.isArray(payload) ? payload : [payload];
  const responses: unknown[] = [];
  for (const msg of messages) {
    const r = await handleRpc(db, msg as Record<string, unknown>, authed);
    if (r) responses.push(r);
  }

  // Only notifications/responses with no reply → 202, nothing to send back.
  if (responses.length === 0) return new Response(null, { status: 202, headers: CORS_HEADERS });

  if (wantsSse) return sse(responses);
  return httpJson(Array.isArray(payload) ? responses : responses[0]);
});
