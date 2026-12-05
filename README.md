# Spy Guy — Full-Stack Multiplayer Party Game

A complete full-stack Node.js + WebSocket social deduction game (for 3–12 players) serving both the frontend UI and real-time room server from a single deployment.

## Features
- **Zero-Config WebSocket Rooms:** Works reliably across mobile 4G/5G and desktop networks with automatic reconnect and Host promotion if a Host leaves.
- **Built-in & Custom Word Pairs:** 60 curated pairs across 6 categories + secret player custom pairs in the lobby.
- **Full Deduction Loop:** Press-and-Hold secret reveal card, Clue turns (with exact-word anti-leak guard + Speech-to-Text spoken clue capture), Live Webchat, optional WebRTC Voice (signaled via WebSocket, with Mute, Push-to-Talk, and speaking meters), Secret Ballots, Tie Revotes, and Mr. White Final Guess.

## Run Locally (Node.js 18+)
```bash
npm install
npm start
```
Open `http://localhost:3000` in multiple browser tabs.

## Deploy Free on Render.com (or Railway / Fly.io)
1. Push `Sharry0976/spy-guy` to GitHub.
2. On [render.com](https://render.com), click **New + → Web Service** and connect `Sharry0976/spy-guy`.
3. **Build Command:** `npm install`
4. **Start Command:** `npm start`
5. Open your Render URL (`https://spy-guy.onrender.com`), click **Create Room**, and share the invite link with everyone!

### Optional: Reliable Remote Voice Chat Across Mobile/Strict NATs
Built-in WebRTC voice uses STUN by default. For players on strict mobile carrier NATs or restrictive firewalls, configure a TURN relay once on the server via environment variables (automatically sent to all players on join):
- `TURN_URL` (or comma-separated `TURN_URLS`), `TURN_USERNAME`, `TURN_CREDENTIAL`
- Or `ICE_SERVERS_JSON` (full JSON array of `RTCIceServer` objects)
