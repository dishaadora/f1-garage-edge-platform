# web: frontend for profiles and UPI contributions

Next.js 16 (App Router, TypeScript), frontend only. All data comes from
`../api` (garage-api) over REST, and live payment status arrives over
socket.io. No secrets live here; the only setting is the API's URL.

## Run locally (PowerShell)

```powershell
# garage-api must be running on :4000 (see ../api/README.md)
Copy-Item .env.example .env.local
npm install
npm run dev        # http://localhost:3000
```

Open the app at `http://localhost:3000`, not `127.0.0.1`: the session cookie
belongs to the hostname, and the API's CORS allows `localhost:3000` only.

## Files

- `src/lib/api.ts`: REST client (`credentials: "include"` sends the session cookie)
- `src/lib/socket.ts`: socket.io client (`withCredentials`)
- `src/lib/types.ts`: API and event shapes (kept in step with `../api` by hand)
- `src/app/page.tsx`: wiring check page (session + live socket state); replaced in step 5
