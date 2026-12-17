# Next.js full-stack starter

Use this starter for a browser application that needs a TypeScript frontend, server routes, app-owned accounts, and saved data.

## What is included

- Next.js App Router and React.
- Email/password signup, signin, signout, and signed HTTP-only sessions.
- A protected dashboard with team membership, profile, password, and activity views.
- Saved data through AIT Foundry's app database helper `#sandbox/db`, and sessions through `#sandbox/auth`. No database server, connection variable, schema or migration of its own.
- Unit tests and a public HTTP integration suite.

The starter does not include billing, password recovery, email delivery, external connectors, cloud provisioning, or a platform identity SDK. Add only what the project needs. Application passwords and sessions identify users of this app only. Never reuse them as credentials for a connector or external service.

## Fast path: add one feature

This guide is everything you need. Do not re-read the starter's files to rediscover it. For a basic feature such as a tracker or list, change only these places:

1. **Look, first:** this app's own look comes before any page. In `app/globals.css`, point the `brand` palette at colours that suit the app (for example `orange` → `emerald` on every line); every page uses `brand-*` classes, never a fixed colour, so this re-themes the whole app. Put the app's name in the dashboard header (`app/(dashboard)/dashboard/layout.tsx`, which says "Dashboard") and in the sign-in heading (`app/(login)/login.tsx`).
2. **Data:** keep each user's records in a subcollection of their user document: add a helper next to the others in `lib/server/data.ts`, such as `export const notes = (userId: string) => user(userId).collection("notes");`. Records shared by a team go under `team(teamId).collection(...)`. There is no schema or migration: a document is a plain object of fields.
3. **Page:** make `app/(dashboard)/dashboard/page.tsx` the feature's main screen, or add `app/(dashboard)/dashboard/<feature>/page.tsx` and a link in `app/(dashboard)/dashboard/layout.tsx`. Start with `const context = await requirePageUser();` and read only `notes(context.user.id)`, for example `(await notes(context.user.id).orderBy("created_at", "desc").limit(50).get()).docs`. Dates come back as Timestamps: call `.toDate()`.
4. **Writes:** add `app/api/<feature>/route.ts` modelled on `app/api/account/profile/route.ts`: `parseFormRequest`, then `requestUserContext` (redirect to `/sign-in` if empty), then a Zod schema from `lib/validation.ts`, then the write under `context.user.id` (`notes(context.user.id).add({ ..., created_at: FieldValue.serverTimestamp() })`; to change or delete a record, use `notes(context.user.id).doc(id)` so another user's id is never reachable), then `formRedirect` back with `success` or `error`. Plain HTML forms that post to the route are enough; no client state library is needed.
5. **Name and icon:** set `title` and `description` in `app/layout.tsx` to the app's own name, and give it its own icon: add `app/icon.svg`, a simple SVG that fits what the app does, and delete the `icons` line from the metadata there. Until then the favicon is the first letter of the project's name (`lib/app-icon.ts`).
6. **Stop:** finish once the code is in place. The preview starts by itself; the checks below are optional follow-ups the person can ask for.

Keep the routes and logic of sign-in, sign-up, profile, security, activity and not-found unchanged unless the request asks for them: they already work and pass the integration suite. Their look follows the brand colours. There is no home page: `/` sends people to the dashboard (and signed-out visitors on to sign-in). If the request asks for a landing page, replace `app/(dashboard)/page.tsx` with one about this app, in its brand colours.

## In AIT Foundry

- The preview and the published app install packages, run `npm run build`, then `npm start` on `0.0.0.0:$PORT`. They have no Docker, Compose or database server for the app to configure: do not run the local setup below inside a Foundry build.
- Keep all saved data in `#sandbox/db` and sessions in `#sandbox/auth`, in server code only (route handlers, server components, server actions). Use only what `#sandbox/db` offers (listed in `.symposia/sandbox/db.d.mts`): the same code then runs wherever the platform publishes the app (Google Cloud or Azure). Preview and published data are separate. Never add a database package, cloud SDK, connection variable or second database, and never keep records in local files: the published app's disk is not kept.
- Prefer subcollections and single-field `orderBy` over several `where` filters on one collection: those need a composite index on Google Cloud.
- Pages that read data render per request: the helpers have no database while the app builds. Pages under `dashboard/` already do (`dynamic = "force-dynamic"` in its layout).
- Uploads: use `#sandbox/files` (`put`, `read`, `url`, `delete`) the same way, with names under the user's id, such as `${context.user.id}/${id}.png`.
- AI features: use `#sandbox/ai` (`ask`, `AIError`; its API is in `.symposia/sandbox/ai.d.mts`) in server code only, never in a client component. It uses the company's AI with no key and counts against the budget, so never import an AI provider SDK or ask for an AI key. Show an `AIError`'s message as it is, check the session first, and pass the signed-in user's id as `visitor`. The page calls your own route, never the helper. The starter has no AI route: add this one only when the person asks for an AI feature.

  ```ts
  // app/api/ask/route.ts
  import { NextRequest } from "next/server";
  import { ask, AIError } from "#sandbox/ai";
  import { requestUserContext } from "@/lib/server/auth";
  import { privateJson } from "@/lib/server/responses";

  export async function POST(request: NextRequest) {
    const context = await requestUserContext(request);
    if (!context) return privateJson({ error: "Unauthorized" }, { status: 401 });
    const { question } = await request.json().catch(() => ({}));
    if (typeof question !== "string" || !question.trim()) return privateJson({ error: "Ask a question" }, { status: 400 });
    try {
      return privateJson({ answer: await ask(question.slice(0, 2000), { system: "You are a helpful assistant.", visitor: context.user.id }) });
    } catch (error) {
      if (error instanceof AIError) return privateJson({ error: error.message }, { status: 503 });
      throw error;
    }
  }
  ```
- `.symposia/sandbox/` is a copy of the platform's helpers, so the app type-checks and builds here. The platform replaces it with its current version on every preview and publish: do not edit it. Its packages (such as `pg`) are installed by the platform; do not add them to `package.json`.
- Declare any new variable in `.symposia/env.json`. `SESSION_SIGNING_KEY` is generated by the platform. A preview (`SYMPOSIA_ENV=dev`) uses non-Secure session cookies so it also works over plain HTTP; the published app keeps them Secure.

## Local setup

Outside AIT Foundry. Requirements: Node 24+, npm, and any PostgreSQL 14+ (the helpers' local store), for example `docker run -d -p 5432:5432 -e POSTGRES_PASSWORD=local-development-only postgres:17-alpine`.

```sh
npm ci
npm install --no-save pg@8.23.1
npm run db:setup
npm run dev
```

`npm run db:setup` creates a private `.env.local` with disposable local values for the settings the platform normally provides (`SYMPOSIA_DATA_BACKEND=postgres`, `SYMPOSIA_DATABASE_URL`, `SESSION_SIGNING_KEY`). It refuses to overwrite an existing file. No real credential is committed. The helpers create their one table on first use.

## Checks

During an AIT Foundry build, do not run this list. Let the preview start, then mention these as optional checks the person can ask for.

```sh
npm run lint
npm run typecheck
npm test
npm run build
npm run test:integration
```

`build` does not need database or signing-key access. Runtime auth and data paths fail closed when the database is unavailable.

`test:integration` requires `pg` (installed as above) and the `.env.local` settings, pointing at the same database as the app under test. By default it starts and stops the built production application. Set `TEST_BASE_URL` to reuse the same suite against an already-running preview or production application. Set `TEST_PREVIEW_GRANT` only when that target is behind the trusted AIT Foundry preview proxy.

## Extending the starter

- Put secret-dependent and data code under `lib/server/` and keep it out of Client Components.
- Validate every request at runtime. TypeScript types do not validate network data.
- Call the server authorization helpers in every protected route or mutation. UI visibility is not authorization.
- Scope every read and write to the signed-in user's or their team's documents. Never trust a browser-supplied user or team ID.
- Use `runTransaction` or `batch` when several documents must change together, as sign-up, profile and password changes do. Keep each to 100 documents or fewer; commit bulk imports in batches of up to 100. Catch `AlreadyExists` and `NotFound` from `#sandbox/db`.
- Keep `GET /api/healthz` as process liveness only. It does not prove database readiness.
- Configure rate limits for signup and signin at the trusted edge before public launch.
- Keep preview embedding support. Do not add `X-Frame-Options: DENY` without coordinating with the platform.

A password change raises the account's session version, which ends its other sessions. Sessions last 24 hours.
