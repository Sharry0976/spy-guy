# spy-guy — Who's the Spy WebSocket Server

Dedicated Node.js + WebSocket (`ws`) backend for the [Who's the Spy](https://sharry0976.github.io/whos-the-spy/) multiplayer game.

## Run Locally (Node.js 18+)
```bash
npm install
npm start
```
Server listens on `http://localhost:3000` (health check at `/health`).

## Deploy Free on Render.com
1. Create a **New Web Service** on [render.com](https://render.com) connected to `Sharry0976/spy-guy`.
2. **Build Command:** `npm install`
3. **Start Command:** `npm start`
4. Select **Free** tier and deploy.
5. Copy your service URL (e.g. `https://spy-guy.onrender.com`), open [https://sharry0976.github.io/whos-the-spy/](https://sharry0976.github.io/whos-the-spy/), expand **Network Settings**, paste `wss://spy-guy.onrender.com`, and click **Use Server**.
