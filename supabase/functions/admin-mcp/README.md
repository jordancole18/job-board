# Association Careers — Admin MCP connector

A remote [MCP](https://modelcontextprotocol.io) server that lets an admin manage
job postings on Association Careers from **ChatGPT** or **Claude**. It speaks
Streamable HTTP (one endpoint, JSON-RPC over POST) and is gated by a single
shared admin bearer token. Behind the token it uses the Supabase service-role
key, so it can act with full admin rights.

> ⚠️ Anyone holding the token can create, edit, feature, and delete **live**
> job postings. Treat it like a password. Rotate it by re-setting the secret.

## Tools exposed

| Tool | What it does |
|------|--------------|
| `list_jobs` | List postings (filter by status / search / featured). |
| `get_job` | Full detail for one posting, including tags. |
| `create_job` | Create a posting (geocodes city+state automatically). |
| `update_job` | Edit fields; re-geocodes if city/state change. |
| `set_job_status` | active / inactive / filled. |
| `set_job_featured` | Feature or unfeature a posting. |
| `set_job_tags` | Replace a posting's category tags. |
| `list_tags` | List the available category tags. |
| `delete_job` | Permanently delete a posting (prefer status changes). |

## 1. Set the secrets

The function needs an admin token. `SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY` are injected by the platform automatically.

```bash
# Generate a strong token, e.g.:
openssl rand -base64 32

supabase secrets set MCP_ADMIN_TOKEN='<the-token-you-generated>'
```

## 2. Deploy — WITH `--no-verify-jwt`

The connector authenticates with its own bearer token, **not** a Supabase JWT,
so JWT verification at the gateway must be off for this function:

```bash
supabase functions deploy admin-mcp --no-verify-jwt
```

Endpoint URL:

```
https://vkszwsghnvoejweewtjc.supabase.co/functions/v1/admin-mcp
```

## 3. Connect from Claude or ChatGPT

The admin token can be supplied two ways. **Use a URL-safe token** (e.g.
`openssl rand -hex 32`) if you plan to use the path form.

**A) Token in the URL path (simplest — works in Claude.ai web with "No sign-in").**
Append the token to the endpoint and pick "No sign-in" in the connector setup:

```
https://vkszwsghnvoejweewtjc.supabase.co/functions/v1/admin-mcp/<MCP_ADMIN_TOKEN>
```

Claude.ai web can only attach a static header via a limited beta, so the path
form is the reliable option there. Tradeoff: the token lives in the URL
(rotatable; see below).

**B) Token in a header (ChatGPT, Claude Desktop, request-header beta).**
Point the connector at the bare endpoint and send the token as any of:
`Authorization: Bearer <token>`, `x-api-key`, `x-auth-token`, or `x-admin-token`.
(`x-api-key`/`x-auth-token` are the names Claude.ai auto-allows.)

> Auth is enforced per tool call, not on the whole request: an unauthenticated
> client can `initialize` and `tools/list` during connector setup, but every
> `tools/call` (all reads and writes) requires the token. The token is never
> read from the query string.
>
> **ChatGPT note:** creating/editing postings (write tools) requires a ChatGPT
> **Business/Enterprise** plan; personal plans get read-only custom connectors.

### Geocoding

`create_job`/`update_job` turn city + state into coordinates via Open-Meteo's
keyless geocoding API (Nominatim/Photon return 403 to the edge runtime's
datacenter IP). State is matched against the result's `admin1` to disambiguate
same-named cities.

## 4. Smoke test from the terminal

```bash
TOKEN='<MCP_ADMIN_TOKEN>'
URL='https://vkszwsghnvoejweewtjc.supabase.co/functions/v1/admin-mcp'

# initialize
curl -s "$URL" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}'

# list tools
curl -s "$URL" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

# list the 5 newest postings
curl -s "$URL" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_jobs","arguments":{"limit":5}}}'
```

A missing/wrong token returns `401`.

## Notes

- Admin-created jobs are attributed to the first `employers.is_admin = true`
  account (its `user_id` and `company_name` are the defaults); pass
  `company_name` on `create_job` to post under a different name.
- Deleting is permanent and cascades tag links. Prefer `set_job_status`
  (`inactive` / `filled`) unless removal is truly intended. `delete_job` is
  marked with the MCP `destructiveHint` annotation, so clients should ask for
  confirmation before running it.
- Job postings contain employer-supplied free text. `list_jobs` deliberately
  omits the long `description`/`requirements` fields (use `get_job` for full
  detail) to limit how much untrusted prose reaches the model in bulk.
- Stateless: no session is retained between requests.
