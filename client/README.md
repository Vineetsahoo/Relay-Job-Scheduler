# Relay client

The website, the sign-in pages and the dashboard, built with React, TypeScript and Vite.

```bash
npm ci
cp .env.example .env     # VITE_API_URL=http://localhost:4000
npm run dev              # http://localhost:5173
npm run lint && npm test && npm run build
```

| Path | What it is |
|---|---|
| `/` | The website |
| `/sign-in`, `/sign-up` | Accounts |
| `/app` | The dashboard, needs the API |
| `/demo` | The same dashboard on sample data, needs nothing |

The design and the rules for motion are in [docs/website.md](../docs/website.md).
