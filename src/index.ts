import { startHookServer } from "./hook.ts";

// Standalone entry point used by the Dockerfile / docker-compose.
const port = Number(process.env.PORT ?? 8090);
const { url } = await startHookServer(port);
console.log(`[hook] auth webhook listening on ${url}`);
