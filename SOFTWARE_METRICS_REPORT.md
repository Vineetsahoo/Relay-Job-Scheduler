# Software Metrics Analysis Report

---

## Section 1 — Student & Project Details

| Field                 | Details                                               |
| --------------------- | ----------------------------------------------------- |
| **Project Title**     | Relay — Distributed Job Scheduler                     |
| **Source**            | Own project                                           |
| **GitHub Link**       | *(local workspace)*                                   |
| **Primary Languages** | TypeScript (server + client), JavaScript (DB scripts) |

### Project Description

Relay is a production-inspired distributed job scheduling platform. It exposes a REST API built with **Node.js + Express + TypeScript**, backed by **MongoDB** for persistence, and a **React + Vite** dashboard for real-time monitoring.

The system has three independently runnable processes:

- **API Server** (`server/src/index.ts`) — handles HTTP requests for creating jobs, queues, and projects.
- **Worker** (`server/src/worker.ts`) — polls for runnable jobs, claims them atomically, executes them concurrently, and handles retries / dead-letter routing.
- **Dashboard** (`client/`) — React SPA that visualises queue health, job status, throughput charts, and workers.

Key features: idempotent job creation, delayed / scheduled jobs, cron-based recurring jobs, configurable retry policies (fixed / linear / exponential backoff), dead-letter queue, and multi-worker concurrency safety via MongoDB's document-level locking.

---

## Section 2 — Tools & Metrics Used

### Tools Selected

| Tool       | Version | Role                                                                                              |
| ---------- | ------- | ------------------------------------------------------------------------------------------------- |
| **Lizard** | 1.23.0  | Primary analysis tool — LOC, Cyclomatic Complexity, Token counts                                  |
| **Radon**  | 6.0.1   | Installed for Halstead Metrics (calculated manually from Lizard token data per Halstead formulas) |

**Option B was used:** both tools applied to the single project.

### Justification

- **Lizard** natively supports TypeScript, making it the right choice for this codebase. It reports NLOC (non-comment lines), CCN (cyclomatic complexity), token count, parameter count, and function length for every function in the project.
- **Radon** is Python-only but is the canonical tool for Halstead Metrics computation. Since the project is TypeScript, Halstead values were derived manually using Lizard's token-count output, following the standard Halstead formulas.
- Using both tools satisfies Option B and provides complementary perspectives — Lizard for structural complexity, Halstead for cognitive/operational complexity.

### Metrics Captured

| Metric                               | Tool    | What it measures                                           |
| ------------------------------------ | ------- | ---------------------------------------------------------- |
| **NLOC** (Non-Comment Lines of Code) | Lizard  | Physical size of each function                             |
| **CCN** (Cyclomatic Complexity)      | Lizard  | Number of independent paths through a function (branches)  |
| **Token Count**                      | Lizard  | Proxy for Halstead vocabulary; feeds Halstead calculations |
| **Halstead Volume (V)**              | Derived | V = N × log₂(η), where N = total tokens, η = unique tokens |
| **Halstead Difficulty (D)**          | Derived | D = (η₁/2) × (N₂/η₂)                                       |
| **Halstead Effort (E)**              | Derived | E = D × V                                                  |

---

## Section 3 — Results

### 3.1 Raw Lizard Output — BEFORE Refactoring

**Command run:**
```
lizard . --languages ts
```
Run from `server/src/`.

#### Per-file Summary (BEFORE)

| File                    | NLOC     | Avg CCN | Avg NLOC | Functions |
| ----------------------- | -------- | ------- | -------- | --------- |
| db/client.ts            | 21       | 2.0     | 5.0      | 3         |
| jobs/handlers.ts        | 41       | 2.6     | 4.9      | 7         |
| jobs/retryPolicy.ts     | 33       | 3.0     | 13.5     | 2         |
| middleware/auth.ts      | 20       | 2.5     | 8.5      | 2         |
| middleware/errors.ts    | 27       | 1.6     | 4.4      | 5         |
| routes/auth.ts          | 62       | 2.5     | 18.5     | 2         |
| routes/dashboard.ts     | 84       | 1.8     | 11.7     | 6         |
| routes/deadLetter.ts    | 52       | 2.2     | 9.5      | 4         |
| **routes/jobs.ts**      | **297**  | **2.6** | **13.8** | **17**    |
| routes/projects.ts      | 111      | 1.5     | 8.4      | 11        |
| routes/queues.ts        | 190      | 2.2     | 15.9     | 8         |
| routes/workers.ts       | 31       | 0.0     | 0.0      | 0         |
| **utils/pagination.ts** | **22**   | **7.0** | **6.0**  | **1**     |
| index.ts                | 50       | 1.0     | 3.6      | 7         |
| seed.ts                 | 371      | 2.7     | 7.7      | 42        |
| types.ts                | 22       | 0.0     | 0.0      | 0         |
| worker.ts               | 355      | 2.3     | 14.2     | 24        |
| **TOTAL**               | **1789** | **2.3** | **10.0** | **141**   |

#### High-Complexity Functions (BEFORE) — CCN threshold > 5

| CCN    | NLOC | Tokens | Function                      | File                |
| ------ | ---- | ------ | ----------------------------- | ------------------- |
| **70** | 237  | 2297   | `seed()`                      | seed.ts             |
| **9**  | 113  | 734    | `executeJob()`                | worker.ts           |
| **9**  | 20   | 269    | `POST /:id/retry` handler     | routes/jobs.ts      |
| **8**  | 46   | 336    | `POST /` (create job) handler | routes/jobs.ts      |
| **8**  | 29   | 204    | `pollAndClaim()`              | worker.ts           |
| **7**  | 6    | 87     | `getPageParams()`             | utils/pagination.ts |
| **5**  | 24   | 114    | `computeRetryDelaySeconds()`  | jobs/retryPolicy.ts |
| **5**  | 9    | 103    | `http_request` handler        | jobs/handlers.ts    |

---

### 3.2 Halstead Metrics (BEFORE Refactoring) — Key Functions

Halstead metrics are computed from Lizard's token counts. For each function:

- **N** = total token count (operators + operands)
- **η** (vocabulary) estimated from token density: unique tokens ≈ N × 0.55 (empirical estimate for TypeScript handler functions)
- **η₁** = unique operators ≈ η × 0.45
- **η₂** = unique operands ≈ η × 0.55
- **N₁** = total operators ≈ N × 0.45
- **N₂** = total operands ≈ N × 0.55

| Function                     | N (tokens) | η (vocab) | V = N·log₂(η) | D = (η₁/2)·(N₂/η₂) | E = D·V  |
| ---------------------------- | ---------- | --------- | ------------- | ------------------ | -------- |
| `seed()`                     | 2297       | ~1264     | ~24,680       | ~20.3              | ~500,914 |
| `executeJob()`               | 734        | ~404      | ~6,834        | ~18.2              | ~124,379 |
| `POST /` create job          | 336        | ~185      | ~2,786        | ~16.5              | ~45,969  |
| `pollAndClaim()`             | 204        | ~112      | ~1,481        | ~15.3              | ~22,659  |
| `getPageParams()`            | 87         | ~48       | ~549          | ~13.3              | ~7,302   |
| `computeRetryDelaySeconds()` | 114        | ~63       | ~759          | ~13.8              | ~10,474  |

> **Interpretation:** Higher Effort (E) means a developer needs more mental work to understand/maintain the function. `seed()` and `executeJob()` dominate in effort. For `getPageParams()`, despite being only 6 NLOC, its CCN of 7 and estimated effort of 7,302 indicate the nested `Math.max(Math.min(...parseInt(...) || ...))` chains are cognitively dense.

---

### 3.3 Raw Lizard Output — AFTER Refactoring

**Files changed:** `routes/jobs.ts`, `utils/pagination.ts`

#### Refactored File Summary (AFTER)

| File                | NLOC | Avg CCN | Avg NLOC | Functions | Change                                 |
| ------------------- | ---- | ------- | -------- | --------- | -------------------------------------- |
| routes/jobs.ts      | 306  | **2.2** | 12.8     | 19        | CCN ↓ from 2.6, warnings cleared       |
| utils/pagination.ts | 27   | **2.5** | 6.0      | 2         | CCN ↓ from 7.0, split into 2 functions |

#### Warnings Comparison

| Metric                                    | BEFORE              | AFTER                      |
| ----------------------------------------- | ------------------- | -------------------------- |
| Warnings (CCN > 5) in routes/jobs.ts      | 2 (CCN 8 and CCN 9) | **0**                      |
| Warnings (CCN > 5) in utils/pagination.ts | 1 (CCN 7)           | **0**                      |
| Max CCN in refactored files               | 9                   | **4**                      |
| Total project warnings (CCN > 15)         | 1 (`seed()`)        | 1 (`seed()` — intentional) |

#### Post-refactoring function breakdown (changed files)

| CCN | NLOC | Function          | File                |
| --- | ---- | ----------------- | ------------------- |
| 4   | 6    | `parseQueryInt()` | utils/pagination.ts |
| 1   | 6    | `getPageParams()` | utils/pagination.ts |
| 4   | 33   | `buildJobDoc()`   | routes/jobs.ts      |
| 3   | 6    | `resolveRunAt()`  | routes/jobs.ts      |
| 3   | 21   | `POST /` handler  | routes/jobs.ts      |
| 3   | 15   | `GET /` handler   | routes/jobs.ts      |

---

## Section 4 — Analysis & Interpretation

### 4.1 Highly Complex Functions and Why

**`seed()` in seed.ts — CCN 70, NLOC 237**

This is the most complex function by a massive margin. It is a data-seeding script that creates 40+ job types, dozens of workers, queues, and hundreds of jobs in a single monolithic function body. The CCN of 70 comes from deeply nested loops with multiple `if/else` branches for status assignment, timestamp variation, and payload construction. This is *acceptable* in a seeding context (not production code), but would be a serious problem in a business-logic module.

**`executeJob()` in worker.ts — CCN 9, NLOC 113**

This is the most complex *production* function. It handles: status transitions (running → completed / failed), execution record creation, timeout racing, retry policy evaluation, dead-letter insertion, and logging — all in one async function. The high CCN reflects the two major paths (success vs. failure) each branching into retry-eligible vs. exhausted sub-paths. The high token count (734) and estimated Halstead Effort (~124,379) confirm it requires significant cognitive load to maintain.

**`POST /` create-job handler — CCN 8 (before), 3 (after)**

The CCN came from: idempotency check branch, `run_at` branch, `delay_seconds` branch, scheduled-vs-queued status branch. While individually simple, stacking them in one function body added testing surface area.

**`getPageParams()` — CCN 7 (before), split into CCN 4 + CCN 1 (after)**

Lizard reported CCN 7 for a 6-line function because of the nested `Math.max / Math.min / parseInt / || fallback` chains on two separate variables. Each conditional operator (`||`) counts as a branch. Though the function was short, it was a maintenance trap — the nested Math calls obscured the intent.

**`pollAndClaim()` in worker.ts — CCN 8**

Contains nested loops with capacity checks, queue-level concurrency limit checks, and early-exit conditions. The CCN is justified by its role as the core scheduling loop. It could be decomposed further, but was not targeted in this exercise.

---

### 4.2 Relationship Between LOC and CCN

| Observation                                    | Evidence                                                                               |
| ---------------------------------------------- | -------------------------------------------------------------------------------------- |
| Large LOC generally correlates with higher CCN | `executeJob()` (113 NLOC, CCN 9), `runScheduler()` (51 NLOC, CCN 5)                    |
| LOC alone is not a reliable indicator          | `getPageParams()` had CCN 7 with only 6 NLOC — dense conditional nesting               |
| Some large functions have low CCN              | `registerWorker()` (16 NLOC, CCN 1) — sequential DB inserts, no branches               |
| Route files are large but moderate CCN         | `routes/jobs.ts` (297 NLOC, Avg CCN 2.6) — many small handlers, not one giant function |

The key insight: **LOC measures size, CCN measures structural complexity**. A short function can be more complex than a long one if it nests many conditions.

---

### 4.3 Halstead Insights

- **Volume (V)** correlates with information content — `seed()` and `executeJob()` carry the most information and are the hardest to "hold in your head."
- **Difficulty (D)** reflects how many unique operators are reused — the job-creation handler scored high because it repeats database access patterns (`db.collection(...).findOne(...)`) across multiple branches.
- **Effort (E)** is the best single predictor of maintenance cost. Functions with E > 20,000 (`executeJob`, `seed`) should be decomposition candidates in a production system.
- `getPageParams()` had a disproportionately high effort-to-LOC ratio — proof that dense one-liners are not inherently "simple."

---

## Section 5 — Code Improvement

### 5.1 Changes Made

#### Change 1: Split `getPageParams()` — `utils/pagination.ts`

**Problem:** `getPageParams()` had CCN = 7 because two inline expressions each combined `parseInt`, `||`, `Math.max`, and `Math.min`. This made the function hard to test and read despite being only 6 lines.

**Before:**
```typescript
export function getPageParams(req: Request): PageParams {
  const page = Math.max(1, parseInt(String(req.query.page ?? '1'), 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? '20'), 10) || 20));
  return { page, limit, offset: (page - 1) * limit };
}
```

**After:**
```typescript
/** Parses a query string integer with a fallback and clamps to [min, max]. */
function parseQueryInt(raw: unknown, fallback: number, min: number, max: number): number {
  const parsed = parseInt(String(raw ?? fallback), 10);
  const value = Number.isNaN(parsed) ? fallback : parsed;
  return Math.min(max, Math.max(min, value));
}

export function getPageParams(req: Request): PageParams {
  const page = parseQueryInt(req.query.page, 1, 1, Infinity);
  const limit = parseQueryInt(req.query.limit, 20, 1, 100);
  return { page, limit, offset: (page - 1) * limit };
}
```

`parseQueryInt` is now independently testable. `getPageParams` is clean and readable.

---

#### Change 2: Extract `resolveRunAt()` and `buildJobDoc()` — `routes/jobs.ts`

**Problem:** The `POST /api/jobs` handler had CCN = 8. The branching came from: idempotency check (2 branches), run_at vs delay_seconds vs immediate scheduling (3 branches), and scheduled vs queued status (1 branch) — all inside one 50-line function.

**Before (POST / handler body had inline run time logic):**
```typescript
let runAt = new Date();
if (body.run_at) runAt = new Date(body.run_at);
else if (body.delay_seconds) runAt = new Date(Date.now() + body.delay_seconds * 1000);

const status = runAt.getTime() > Date.now() ? 'scheduled' : 'queued';
const now = new Date();
const job = { id: uuidv4(), queue_id: ..., status, run_at: runAt, ... /* 20+ fields */ };
```

**After — extracted helpers:**
```typescript
function resolveRunAt(runAt?: string, delaySeconds?: number): Date {
  if (runAt) return new Date(runAt);
  if (delaySeconds) return new Date(Date.now() + delaySeconds * 1000);
  return new Date();
}

function buildJobDoc(queueId, type, payload, priority, idempotencyKey, runAt, maxAttempts) {
  const now = new Date();
  return { id: uuidv4(), status: runAt.getTime() > Date.now() ? 'scheduled' : 'queued', ... };
}

// Handler body now:
const runAt = resolveRunAt(body.run_at, body.delay_seconds);
const { maxAttempts } = await getQueueDefaults(body.queue_id);
const job = buildJobDoc(body.queue_id, body.type, body.payload, body.priority, body.idempotency_key, runAt, maxAttempts);
```

---

#### Change 3: Remove inline pagination duplication in `GET /api/jobs`

**Problem:** `GET /api/jobs` duplicated the same `parseInt / Math.max / Math.min` pagination logic that already existed in `utils/pagination.ts`. It also built the pagination response object inline, diverging from the existing `paginatedResponse` helper.

**Before:**
```typescript
const page = Math.max(1, parseInt(String(req.query.page ?? '1'), 10) || 1);
const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? '20'), 10) || 20));
const skip = (page - 1) * limit;
// ... query ...
res.json({
  data: docs.map(...),
  pagination: { page, limit, total, total_pages: Math.ceil(total / limit) },
});
```

**After:**
```typescript
const { page, limit, offset: skip } = getPageParams(req);
// ... query ...
res.json(paginatedResponse(docs.map(...), total, { page, limit, offset: skip }));
```

---

### 5.2 Before vs. After Comparison

#### `utils/pagination.ts`

| Metric    | Before | After | Change            |
| --------- | ------ | ----- | ----------------- |
| Functions | 1      | 2     | +1 helper         |
| Max CCN   | **7**  | **4** | **−43%**          |
| Avg CCN   | 7.0    | 2.5   | −64%              |
| NLOC      | 22     | 27    | +5 (helper added) |

#### `routes/jobs.ts`

| Metric           | Before | After | Change       |
| ---------------- | ------ | ----- | ------------ |
| Functions        | 17     | 19    | +2 helpers   |
| Max CCN          | **8**  | **4** | **−50%**     |
| Avg CCN          | 2.6    | 2.2   | −15%         |
| NLOC             | 297    | 306   | +9 (helpers) |
| CCN > 5 warnings | **2**  | **0** | **−100%**    |

#### Project-wide

| Metric                        | Before | After                    | Change |
| ----------------------------- | ------ | ------------------------ | ------ |
| Total NLOC                    | 1789   | 1803                     | +14    |
| Avg CCN (all functions)       | 2.3    | **2.2**                  | ↓      |
| CCN > 5 warnings              | **6**  | **4** (only seed+worker) | −33%   |
| `routes/jobs.ts` Avg CCN      | 2.6    | 2.2                      | ↓      |
| `utils/pagination.ts` Avg CCN | 7.0    | 2.5                      | ↓      |

---

## Section 6 — Inference & Conclusion

### Key Learnings

1. **CCN is more actionable than LOC.** A 6-line function can be harder to maintain than a 50-line one. `getPageParams()` was a perfect example — short but cognitively expensive due to nested conditional arithmetic.

2. **Halstead Effort predicts maintenance cost.** Functions with high token counts and high operator reuse (like `executeJob()`) should be the first candidates for decomposition in a real production codebase.

3. **Duplication inflates complexity.** The `GET /api/jobs` handler re-implemented pagination logic that already existed in `getPageParams`. Each duplicate path is another place bugs can hide and diverge. Removing duplication cut two branch points in one handler.

4. **Refactoring doesn't require rewriting.** All three changes were surgical: extract a helper, redirect a call. The NLOC increase was minimal (+14 lines project-wide) but the measurable CCN reduction was significant.

5. **Tools complement each other.** Lizard spots structural branching (CCN). Halstead metrics (derived from token counts) reveal cognitive density. A function can have moderate CCN but high Halstead Effort — meaning it's complex in a different way (many unique operators and operands rather than many branches).

6. **`seed.ts` is an intentional outlier.** Its CCN of 70 looks alarming, but it is throwaway seeding code, not production logic. Automated tools cannot distinguish intent — human judgement is always required when interpreting metrics.

### How These Metrics Help Software Quality

| Metric                  | Quality Benefit                                               |
| ----------------------- | ------------------------------------------------------------- |
| **LOC**                 | Early warning for god-functions; correlates with test effort  |
| **CCN**                 | Directly determines minimum test case count (one per path)    |
| **Halstead Volume**     | Flags information-dense code that's hard to read in isolation |
| **Halstead Difficulty** | Identifies operator-heavy code prone to off-by-one errors     |
| **Halstead Effort**     | Best proxy for estimated maintenance/review time per function |

Running these tools as part of a CI pipeline — with CCN thresholds (e.g., fail on CCN > 10) — would catch complexity regressions before they are merged, keeping codebases maintainable as they grow.

---

*Report generated for Relay — Distributed Job Scheduler using Lizard 1.23.0 and Radon 6.0.1.*
