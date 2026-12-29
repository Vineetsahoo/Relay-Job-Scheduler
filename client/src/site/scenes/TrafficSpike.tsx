import { useEffect, useRef, useState } from 'react';
import { fitCanvas, reducedMotion, scrollSpeed, whileVisible } from '../motion';

const RATE = 5; // starts per second, like a queue with rate_limit { max: 5, per_seconds: 1 }
const MAX_WAITING = 420;

interface Dot { x: number; y: number; vy: number; hue: number }
interface Out { x: number; hue: number }

/** Your scroll speed is the incoming traffic. The queue takes the spike; the endpoint never sees it. */
export function TrafficSpike() {
  const root = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const inbox = useRef(0);
  const [read, setRead] = useState({ incoming: 0, waiting: 0, peak: 0 });

  useEffect(() => {
    const still = reducedMotion();
    const falling: Dot[] = [];
    const waiting: Dot[] = [];
    const out: Out[] = [];
    let owed = 0;
    let credit = 0;
    let arrivals = 0;
    let clock = 0;
    let peak = 0;
    let n = 0;

    return whileVisible(root.current!, (dt) => {
      const fit = canvas.current && fitCanvas(canvas.current);
      if (!fit) return;
      const { ctx, w, h } = fit;
      const small = w < 640;
      const r = small ? 7 : 13;
      const gap = r * 2 + 3;
      const tank = { l: w * (small ? 0.08 : 0.3), r: w * (small ? 0.92 : 0.7), top: h * 0.2, floor: h * 0.76 };
      const cols = Math.max(4, Math.floor((tank.r - tank.l - r) / gap));
      const cell = (i: number) => ({
        x: tank.l + r + 3 + (i % cols) * gap + (Math.floor(i / cols) % 2 ? gap / 2 - 2 : 0),
        y: tank.floor - r - 3 - Math.floor(i / cols) * (gap * 0.9),
      });

      // Arrivals: one request for every 28 px scrolled, plus whatever the button sent.
      owed += (Math.abs(scrollSpeed.current) / 28) * dt + inbox.current;
      inbox.current = 0;
      while (owed >= 1) {
        owed -= 1;
        arrivals += 1;
        n += 1;
        if (falling.length + waiting.length < MAX_WAITING) {
          falling.push({ x: tank.l + Math.random() * (tank.r - tank.l), y: -r - Math.random() * h * 0.2, vy: 380 + Math.random() * 260, hue: n % 5 });
        }
      }

      // Departures: a steady rate, never more, however full the tank is.
      credit = Math.min(1, credit + RATE * dt);
      if (credit >= 1 && waiting.length) {
        credit -= 1;
        out.push({ x: 0, hue: waiting.shift()!.hue });
      }

      for (let i = falling.length - 1; i >= 0; i--) {
        const d = falling[i];
        d.vy += 1500 * dt;
        d.y += d.vy * dt;
        if (still || d.y >= cell(waiting.length).y) {
          falling.splice(i, 1);
          waiting.push(d);
        }
      }

      const paint = ['#C6FF33', '#FFFFFF', '#C6FF33', '#B89BFF', '#FFFFFF'];
      const dot = (x: number, y: number, hue: number) => {
        ctx.fillStyle = paint[hue];
        ctx.beginPath();
        ctx.arc(x, y, r, 0, 6.2832);
        ctx.fill();
      };
      ctx.clearRect(0, 0, w, h);

      // The tank and its outlet pipe.
      const pipeY = h * 0.9;
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = small ? 4 : 6;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      const mid = (tank.l + tank.r) / 2;
      const mouth = r + 9;
      ctx.beginPath();
      ctx.moveTo(tank.l - 6, tank.top);
      ctx.lineTo(tank.l - 6, tank.floor + 2);
      ctx.lineTo(mid - mouth, tank.floor + 2);
      ctx.lineTo(mid - mouth, pipeY + mouth);
      ctx.lineTo(w, pipeY + mouth);
      ctx.moveTo(tank.r + 6, tank.top);
      ctx.lineTo(tank.r + 6, tank.floor + 2);
      ctx.lineTo(mid + mouth, tank.floor + 2);
      ctx.lineTo(mid + mouth, pipeY - mouth);
      ctx.lineTo(w, pipeY - mouth);
      ctx.stroke();

      falling.forEach((d) => dot(d.x, d.y, d.hue));
      waiting.forEach((d, i) => {
        const c = cell(i);
        d.x += (c.x - d.x) * Math.min(1, dt * 12);
        d.y += (c.y - d.y) * Math.min(1, dt * 12);
        dot(d.x, d.y, d.hue);
      });
      const run = w - mid + r;
      for (let i = out.length - 1; i >= 0; i--) {
        const o = out[i];
        o.x += (small ? 220 : 340) * dt;
        const drop = pipeY - tank.floor;
        if (o.x < drop) dot(mid, tank.floor + o.x, o.hue);
        else dot(mid + o.x - drop, pipeY, o.hue);
        if (o.x - drop > run) out.splice(i, 1);
      }

      clock += dt;
      if (clock >= 0.25) {
        const incoming = Math.round(arrivals / clock);
        peak = Math.max(peak, incoming);
        const next = { incoming, waiting: waiting.length, peak };
        setRead((p) => (p.incoming === next.incoming && p.waiting === next.waiting && p.peak === next.peak ? p : next));
        clock = 0;
        arrivals = 0;
      }
    });
  }, []);

  return (
    <section className="spike" ref={root} aria-labelledby="spike-title">
      <div className="spike-stage on-ink">
        <canvas ref={canvas} aria-hidden="true" />
        <div className="spike-copy">
          <h2 id="spike-title" className="shout">Your scroll is a traffic spike.</h2>
          <p>Scroll as hard as you like. Every flick becomes a burst of jobs, and the queue passes them on at five a second.</p>
          <button className="pill pill-lime" onClick={() => { inbox.current += 60; }}>Send 60 jobs at once</button>
        </div>
        <dl className="spike-read">
          <div><dt>You, right now</dt><dd>{read.incoming}/s</dd></div>
          <div><dt>Your worst burst</dt><dd>{read.peak}/s</dd></div>
          <div><dt>Waiting safely</dt><dd>{read.waiting}</dd></div>
          <div className="is-lime"><dt>Your endpoint sees at most</dt><dd>{RATE}/s</dd></div>
        </dl>
      </div>
    </section>
  );
}
