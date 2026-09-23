import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * The client build only. There is no dev-server config here on purpose:
 * server/index.ts runs Vite in middleware mode so the API and the app share
 * one process and one port, which keeps `npm run dev` a single command on
 * every platform.
 *
 * The one exception is allowedHosts, and it is not optional for this product.
 * Browser voice needs Vapi to reach this server from the internet, so
 * development runs behind a tunnel — and Vite refuses any Host header it does
 * not recognise, with "Blocked request. This host is not allowed."
 *
 * That refusal is easy to misread. Our own routes are matched before Vite sees
 * the request, so the API answers normally over the tunnel while the app
 * itself returns the block page: every server-side test passes and the screen
 * is blank.
 */

/**
 * The tunnel host, taken from the URL Vapi is already told to call back on.
 *
 * Deriving it rather than accepting a wildcard keeps the exception narrow: the
 * only extra host allowed is the one this deployment has deliberately
 * published. An unset or malformed value allows nothing extra.
 */
function tunnelHost(): string[] {
  const url = process.env.PUBLIC_BASE_URL;
  if (!url) return [];
  try {
    const { hostname } = new URL(url);
    return hostname && hostname !== 'localhost' ? [hostname] : [];
  } catch {
    return [];
  }
}

export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  server: { allowedHosts: tunnelHost() },
});
