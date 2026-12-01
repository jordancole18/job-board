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

**Claude (claude.ai / Desktop):** Settings → Connectors → *Add custom connector*
→ paste the endpoint URL. When asked for authentication, choose a bearer token /
API key and paste the `MCP_ADMIN_TOKEN` value (sent as `Authorization: Bearer …`).

**ChatGPT (connectors / developer mode):** Add a connector → MCP server URL =
the endpoint above → Authentication = *API key / Bearer* → paste the token.

> Auth is header-only: `Authorization: Bearer <token>`, or an `X-Admin-Token`
> header. A token is never read from the query string — that would leak the
> secret into access logs and browser history.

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
