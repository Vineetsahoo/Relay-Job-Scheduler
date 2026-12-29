import gsap from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import { SplitText } from 'gsap/SplitText';
import Lenis from 'lenis';

gsap.registerPlugin(ScrollTrigger, SplitText);
export { gsap, ScrollTrigger, SplitText };

export const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Smoothed scroll speed in pixels per second; positive is down. Every velocity effect reads this. */
export const scrollSpeed = { current: 0 };

let lenis: Lenis | null = null;

/** Smooth scrolling and the speed meter for the website. Returns the cleanup. */
export function startScroll(): () => void {
  if (!reducedMotion()) {
    lenis = new Lenis({ lerp: 0.12 });
    lenis.on('scroll', ScrollTrigger.update);
  }
  let last = window.scrollY;
  const onTick = (time: number, deltaMs: number) => {
    lenis?.raf(time * 1000);
    const y = window.scrollY;
    const dt = Math.max(deltaMs, 1) / 1000;
    const speed = (y - last) / dt;
    last = y;
    scrollSpeed.current += (speed - scrollSpeed.current) * Math.min(1, dt * 9);
    if (Math.abs(scrollSpeed.current) < 1) scrollSpeed.current = 0;
  };
  gsap.ticker.add(onTick);
  return () => {
    gsap.ticker.remove(onTick);
    lenis?.destroy();
    lenis = null;
    scrollSpeed.current = 0;
  };
}

export function jumpToTop(): void {
  if (lenis) lenis.scrollTo(0, { immediate: true, force: true });
  window.scrollTo(0, 0);
}

export function lockScroll(locked: boolean): void {
  if (locked) lenis?.stop();
  else lenis?.start();
}

/** Calls `frame` on every animation frame while `el` is on screen. Returns the cleanup. */
export function whileVisible(el: Element, frame: (seconds: number) => void): () => void {
  let on = false;
  const tick = (_t: number, deltaMs: number) => frame(Math.min(deltaMs, 100) / 1000);
  const io = new IntersectionObserver(([e]) => {
    if (e.isIntersecting === on) return;
    on = e.isIntersecting;
    if (on) gsap.ticker.add(tick);
    else gsap.ticker.remove(tick);
  });
  io.observe(el);
  return () => {
    io.disconnect();
    gsap.ticker.remove(tick);
  };
}

/** Sizes a canvas to its box at up to 2x and returns a drawing context in CSS pixels. */
export function fitCanvas(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; w: number; h: number } | null {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx || !w || !h) return null;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}
