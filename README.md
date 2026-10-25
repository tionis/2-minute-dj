# 2-Minute DJ

A second-screen music party game. A host runs the TV view while players join with a four-letter code, queue YouTube highlights, vote, and take turns as DJ.

## Architecture

- **Cloudflare Worker:** one Worker serves the statically exported Next.js 16 frontend as static assets and the realtime API on the same origin. There is no server to run or maintain.
- **Rooms:** each four-letter room code is one SQLite-backed Durable Object holding the authoritative state. Clients connect with hibernatable WebSockets, so idle rooms cost nothing while connections stay open.
- **Persistence:** every change is validated and written to the Durable Object's storage, with a last-known-good backup, before it is acknowledged.
- **Timers:** a Durable Object alarm fires at the end of the current track; nothing polls.
- **Identity:** random host and player credentials stored locally in each browser. No external identity provider is required.

Clients send explicit commands such as `queueSong`, `pause`, `kickPlayer`, and `endSession`. Only the server mutates shared state, creates timestamps, advances tracks, validates permissions, revokes kicked sessions, creates shareable summaries, and persists snapshots. Commands are retried with the same ID until acknowledged, making an acknowledgement lost during reconnect safe.

Rooms are forgotten 24 hours after their last change once nobody is connected. Public, credential-free session summaries use short server-backed links and expire after 90 days.

## Requirements

- Node.js 22 or newer; Node.js 24 is used in CI.
- npm.
- A Cloudflare account to deploy. The Workers Free plan covers SQLite-backed Durable Objects.

## Local development

Install dependencies:

```bash
npm ci
```

Start the Worker locally (the real Workers runtime, with local Durable Object storage in `.wrangler/`):

```bash
npm run dev:server
```

In another terminal, start Next.js:

```bash
npm run dev
```

Then open `http://localhost:3000`. To try the production build on one origin instead, run `npm run preview` and open `http://localhost:8787`.

## Verification

```bash
npm run typecheck
npm test
npm run build
npm run build:server
```

The test suite covers authoritative commands and timestamps, queue limits and ownership, voting windows, single-player advancement, kick revocation, command retry/deduplication, reconnection, alarm scheduling, session summaries, expiry, and storage corruption recovery.

## Deployment

```bash
npx wrangler login
npm run deploy
```

This builds the frontend and deploys the Worker, its assets, and both Durable Object classes to `2-minute-dj.<subdomain>.workers.dev`. To serve it on your own domain, add a [custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) to the Worker.

The `Test and deploy` workflow runs type checks, tests, and both builds. On `main` it also deploys once the repository has `CLOUDFLARE_API_TOKEN` (with the *Edit Cloudflare Workers* template) and `CLOUDFLARE_ACCOUNT_ID` secrets; without them the deploy step is skipped.

## License

MIT
