# Hprime Backend

Fastify-based API and WebSocket server powering the Hprime application.

Designed for low latency and high concurrency, handling search indexing, background queues, and real-time syncing across clients.

### Stack
- Fastify 5 + TypeBox (Strict schema validation)
- Socket.IO (Real-time events)
- Supabase / PostgreSQL
- Redis / Bull (Queueing engine)
- TypeScript

### Running Locally

Ensure Redis and Postgres (via Supabase) are running. Copy `.env.example` into `.env` and fill out your keys:

```env
PORT=4000
NODE_ENV=development
FRONTEND_URL=http://localhost:3002
SUPABASE_URL=...
SUPABASE_SERVICE_KEY=...
SUPABASE_ANON_KEY=...
```

Then get the server running:
```bash
npm install
npm run dev
```

### Architecture Notes
- We enforce total type safety across edge boundaries using `@fastify/type-provider-typebox`. 
- Scheduled syncs and heavy indexing tasks are offloaded to Bull queues to keep the main Fastify event loop unblocked.
- Swagger docs are generated dynamically from our route schemas, available at `/documentation` when running in dev mode.
