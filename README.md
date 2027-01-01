# Halla

Halla is a hotel and package-planning application. The production web app is hosted at [halla-app.pages.dev](https://halla-app.pages.dev).

## Architecture

- **Frontend:** `index.html` is the current application source. It uses Supabase Auth for administrator/staff sign-in and loads the Supabase JavaScript client from jsDelivr.
- **Database and authentication:** Supabase project `halla-concierge`.
- **Application API:** Cloudflare Worker `halla-api` at [halla-api.mmoamenahmed057.workers.dev](https://halla-api.mmoamenahmed057.workers.dev).
- **Source control:** GitHub repository; `main` is the shared application source branch.

External links shown in the app (transport providers, references, and the Google Sheet) are information links. They should not be treated as authenticated API integrations unless a corresponding server-side connection is added.

## Source of truth and data safety

- Hotel, price, transfer, commission, and staff records are stored in Supabase.
- Hotel IDs are positional references used by the frontend dataset. Do not renumber or delete hotel master rows directly.
- Price IDs are database identities, not array positions. Never assume price IDs are contiguous or match the order of `DB.prices`.
- The sync planner matches price rows by their content key and reports collisions instead of overwriting different prices. Review unresolved price differences before syncing; do not bypass the conflict guard.
- A private pre-cleanup copy of the original price table and a mapping of removed exact duplicates are retained in Supabase's `private` schema.

## Development and checks

Node.js 20+ is required for Worker checks:

```bash
cd backend/halla-api
npm test
node --check src/index.js
```

GitHub Actions runs the Worker tests and frontend inline-JavaScript syntax check on pushes to `main` and `feature/halla-api-backend`, and on pull requests targeting `main`.

See [the Arabic Worker operations guide](backend/halla-api/README_AR.md) for API routes, access controls, configuration, and deployment notes.

## Archived packages

The ZIP files in the repository root are retained as historical packages. They are not the authoritative source for the live app; use `index.html` and the current Worker source under `backend/halla-api`.
