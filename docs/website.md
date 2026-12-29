# The website

The product is called Relay, so the site is a relay race. A job is a baton, workers are the characters who carry it, and every scene shows something the server really does. If a new animation does not explain a feature, leave it out.

## Design

| Token | Value | Used for |
|---|---|---|
| `--violet` | `#7D39EB` | The brand surface, main buttons |
| `--lime` | `#C6FF33` | Success, the second half of a headline |
| `--ink` | `#0B0B0D` | Text, dark surfaces |
| `--paper` | `#F4F3F7` | Dashboard background |
| `--red` | `#D92D4A` | Failure only |

Headlines are Anton in capitals, everything else is Inter Tight, and code is JetBrains Mono. The fonts ship with the site, so no request goes to a third party. Tokens live in `client/src/styles/base.css`.

## Scenes on the home page

| Scene | What it shows | File |
|---|---|---|
| The race | Leases and fences. Click a worker to kill it | `site/sim/RelayTrack.tsx`, rules in `engine.ts` |
| Tapes | The feature list, driven by scroll speed | `site/scenes/VelocityTape.tsx` |
| Five legs | One job from enqueue to recovery, pinned and moving sideways | `site/scenes/FiveLegs.tsx` |
| Six answers | Failures and what Relay does about each | `site/scenes/SixAnswers.tsx` |
| Traffic spike | A rate limit. Your scroll speed is the incoming traffic | `site/scenes/TrafficSpike.tsx` |
| Chaos field | The 2,000 job test run, played by scrolling | `site/scenes/ChaosField.tsx` |

The "Lost" number in the race is calculated from the simulation. `engine.test.ts` kills workers at random for 20,000 steps and expects it to stay at 0. The chaos field uses the totals of a real CI run. Which dot was retried is made up, because the run records totals only.

## Rules for motion

- `site/motion.ts` owns smooth scrolling and one speed meter. Scenes read `scrollSpeed` and do not measure it themselves.
- Canvas and simulation loops go through `whileVisible`, so they stop when they are off screen.
- With reduced motion on, the race waits for a button, the five legs stack as normal sections, the chaos field shows its final state and pages change without the transition.
- Links are real links. The page transition is added on click, so new tabs and the back button behave normally.
- In the dashboard, motion only answers something the user did. The command palette opens from the keyboard and has none.

## The sample dashboard

`/demo` renders the same screens as `/app`, with `client/src/sample/sampleApi.ts` in place of the network. It uses the queues and job types of `server/src/seed.ts`, and it moves forward in time while you watch. A reload resets it.

## Hosting the site on its own

`client/` builds to static files. The website and `/demo` work without the API; sign-in needs it. `client/vercel.json` sends every path to `index.html` for a Vercel project whose root directory is `client`.

## Third-party components

`ClickSpark` and `Magnet` come from [React Bits](https://github.com/DavidHDev/react-bits). The tapes follow the idea of its ScrollVelocity, rebuilt on GSAP to avoid a second animation library.
