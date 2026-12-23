import { createEchoServer } from './receiver';

const secret = process.env.RELAY_SIGNING_SECRET ?? '';
if (!secret) {
  console.error('RELAY_SIGNING_SECRET is required (the signing_secret returned once by POST /api/projects)');
  process.exit(1);
}
const failRate = process.env.FAIL_RATE === undefined || process.env.FAIL_RATE === '' ? 0.2 : Number(process.env.FAIL_RATE);
if (!(failRate >= 0 && failRate <= 1)) {
  console.error('FAIL_RATE must be a number between 0 and 1');
  process.exit(1);
}
const port = Number(process.env.PORT ?? 8080);
const server = createEchoServer({ secret, failRate });
server.listen(port, () => console.log(JSON.stringify({ event: 'listening', port, fail_rate: failRate })));
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => server.close(() => process.exit(0)));
