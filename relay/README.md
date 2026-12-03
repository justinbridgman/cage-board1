# LSU Cage Relay

Receives TrackMan B1 Live Play-by-Play webhooks and pushes each pitch/hit to the Cage Delay Board.

## Deploy (Cloudflare, no installs)
1. dash.cloudflare.com → Workers & Pages → Create → Import a repository → pick `justinbridgman/cage-board1`.
2. Set **Root directory** to `relay`, keep the build defaults, Deploy.
3. Worker → Settings → Variables and Secrets → add secret `RELAY_KEY` (any long random word). Redeploy.
4. Open `https://<worker>.workers.dev/` — should show `{"ok":true,...}`.

## Give TrackMan support these two URLs
- Session webhook: `https://<worker>.workers.dev/tm/session?key=<RELAY_KEY>`
- Ball webhook:    `https://<worker>.workers.dev/tm/ball?key=<RELAY_KEY>`

## Connect the board
Board controls → TrackMan relay → paste `https://<worker>.workers.dev` → Connect.
Check the pipeline any time: `https://<worker>.workers.dev/tm/test?key=<RELAY_KEY>` puts a fake pitch + hit on the board.
See what TrackMan actually sent (fields/units): `https://<worker>.workers.dev/tm/recent?key=<RELAY_KEY>`.
