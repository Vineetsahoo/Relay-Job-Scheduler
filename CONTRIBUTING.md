# Contributing to Relay

Bug reports, fixes and documentation are all welcome. For a larger change, open an issue first so nobody builds something that cannot be merged.

## Set up

You need Node.js 22 and a MongoDB 6.0+ replica set. The integration tests start one for you.

```bash
git clone https://github.com/Vineetsahoo/Relay-Job-Scheduler.git
cd Relay-Job-Scheduler
(cd server && npm ci && cp .env.example .env)   # set the two secrets in server/.env
(cd client && npm ci && cp .env.example .env)
```

Then run `npm run migrate`, `npm run dev` and `npm run worker` in `server/`, and `npm run dev` in `client/`. `npm run seed` adds sample data and a login.

If you only work on the website, you can skip the server. The home page and the sample dashboard at `/demo` need no backend.

## Where things are

| Folder | What is in it |
|---|---|
| `server/src/core` | Claiming, leases, fences, the reaper, cron, slots |
| `server/src/delivery` | HTTP delivery, signing, the SSRF guard |
| `server/src/routes`, `server/src/api/v1` | The dashboard API and the public API |
| `server/src/db` | Indexes and migrations |
| `client/src/site` | The website: scenes, page transition, the race simulation |
| `client/src/auth` | Sign in and sign up |
| `client/src/app`, `client/src/pages` | The dashboard |
| `client/src/sample` | The in-memory API behind `/demo` |
| `scripts` | The smoke test, the chaos test, the demo receiver |

## Before you open a pull request

Run what CI runs.

```bash
cd server
npm run typecheck && npm run lint
npm run test:unit
npm run test:integration      # downloads MongoDB, or set MONGO_URL to use your own
```

```bash
cd client
npm run lint && npm test && npm run build
```

Then check:

- [ ] A bug fix has a test that fails without the fix.
- [ ] A change to an endpoint is in [docs/api.md](docs/api.md), and in `client/src/sample/sampleApi.ts` if the dashboard uses it.
- [ ] A new index goes in `server/src/db/indexes.ts` and raises `SCHEMA_VERSION`.
- [ ] Anything a user notices is in [CHANGELOG.md](CHANGELOG.md).
- [ ] Screens work with a keyboard, at 390 px wide, and with reduced motion switched on.

Changes to claiming, leases or the reaper also need a run of the chaos test. Start the CI workflow by hand from the Actions tab.

## Style

- Commit messages follow `type(scope): what changed`, for example `fix(cron): fire once after a clock change`.
- Comments say why. The code already says what.
- Text on screen uses short, plain sentences and says what to do next. Read [docs/website.md](docs/website.md) before you add motion or a new color.

## Security problems

Please do not open a public issue for a vulnerability. Use **Report a vulnerability** on the repository's Security tab. If that button is not there, open an issue that only asks for a private contact.

## Licence

Your contribution is released under the [MIT licence](LICENSE.md).
