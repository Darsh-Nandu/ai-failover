import { useCallback, useEffect, useMemo, useRef, type RefObject } from 'react';
import { still } from './hooks.tsx';

/** Moves the plug. Each call ends when the movement does. */
export interface CableControl {
  goTo(index: number): Promise<void>;
  jolt(): void;
  flow(on: boolean): void;
}

/** One coordinate that is pulled to its target like a weight on a spring. */
class Spring {
  value: number;
  speed = 0;
  private readonly pull: number;
  private readonly drag: number;
  constructor(value: number, pull: number, drag: number) {
    this.value = value;
    this.pull = pull;
    this.drag = drag;
  }
  step(target: number, dt: number) {
    this.speed += ((target - this.value) * this.pull - this.speed * this.drag) * dt;
    this.value += this.speed * dt;
  }
}

const BODY = 58; // the plug without its prongs
const PRONGS = 26;

/**
 * The cable from the app to a provider, drawn behind the board so that the prongs vanish in the socket.
 * `stage` holds an element marked data-outlet, where the cable starts, and one data-socket per provider.
 */
export function useCable(stage: RefObject<HTMLElement | null>) {
  const path = useRef<SVGPathElement>(null);
  const light = useRef<SVGPathElement>(null);
  const plug = useRef<SVGGElement>(null);
  const live = useRef({ index: 0, out: 0, wake: () => {}, settled: [] as (() => void)[] });

  useEffect(() => {
    const box = stage.current!;
    const x = new Spring(0, 520, 34);
    const y = new Spring(0, 420, 32);
    const slackX = new Spring(0, 90, 9);
    const slackY = new Spring(0, 90, 9);
    let frame = 0;
    let last = 0;
    let quiet = 0;
    let placed = false;

    const draw = (now: number) => {
      const dt = Math.min(0.032, (now - last) / 1000 || 0.016);
      last = now;
      const base = box.getBoundingClientRect();
      const outlet = box.querySelector('[data-outlet]')?.getBoundingClientRect();
      const sockets = box.querySelectorAll('[data-socket]');
      const socket = sockets[Math.min(live.current.index, sockets.length - 1)]?.getBoundingClientRect();
      if (!outlet || !socket || !plug.current) return void (frame = 0);

      const narrow = base.width < 940;
      const size = narrow ? 0.56 : 1;
      const targetX = socket.left - base.left - live.current.out * (narrow ? 30 : 74);
      const targetY = socket.top + socket.height / 2 - base.top;
      const startX = outlet.left + outlet.width / 2 - base.left;
      const startY = outlet.top + outlet.height / 2 - base.top;
      if (!placed || still()) {
        placed = true;
        Object.assign(x, { value: targetX, speed: 0 });
        Object.assign(y, { value: targetY, speed: 0 });
        Object.assign(slackX, { value: (startX + targetX) / 2, speed: 0 });
        Object.assign(slackY, { value: (startY + targetY) / 2, speed: 0 });
      } else {
        x.step(targetX, dt);
        y.step(targetY, dt);
        slackX.step((startX + x.value) / 2, dt);
        slackY.step((startY + y.value) / 2, dt);
      }

      const back = x.value - BODY * size; // where the cable enters the plug
      const swingX = slackX.value - (startX + x.value) / 2;
      const swingY = slackY.value - (startY + y.value) / 2;
      let line: string;
      if (narrow) {
        // Down the left edge, then into the row
        const drop = Math.max(20, y.value - startY);
        line = `M${startX} ${startY} C${startX + swingX} ${startY + drop * 0.75} ${startX - 3 + swingX} ${y.value} ${back + 3} ${y.value}`;
      } else {
        const reach = Math.max(60, (back - startX) * 0.62);
        const sag = 26;
        line = `M${startX} ${startY} C${startX + reach + swingX} ${startY + sag + swingY * 1.6} ${back - reach + swingX} ${y.value + sag + swingY * 1.6} ${back + 4} ${y.value}`;
      }
      path.current!.setAttribute('d', line);
      light.current!.setAttribute('d', line);
      plug.current.setAttribute('transform', `translate(${x.value} ${y.value}) scale(${size}) rotate(${Math.max(-14, Math.min(14, y.speed * 0.012))})`);

      const moving = Math.abs(x.speed) + Math.abs(y.speed) + Math.abs(slackY.speed) > 2 || Math.abs(x.value - targetX) + Math.abs(y.value - targetY) > 0.4;
      if (Math.abs(x.value - targetX) < 5 && Math.abs(y.value - targetY) < 5) live.current.settled.splice(0).forEach((done) => done());
      quiet = moving ? 0 : quiet + 1;
      // Rows can still be growing, so it watches a little longer than it moves
      frame = quiet > 40 ? 0 : requestAnimationFrame(draw);
    };
    const wake = () => {
      quiet = 0;
      if (!frame) {
        last = performance.now();
        frame = requestAnimationFrame(draw);
      }
    };
    live.current.wake = wake;
    wake();
    const sizes = new ResizeObserver(wake);
    sizes.observe(box);
    box.querySelectorAll('[data-socket]').forEach((el) => sizes.observe(el.parentElement!));
    void document.fonts?.ready.then(wake);
    return () => {
      cancelAnimationFrame(frame);
      sizes.disconnect();
      live.current.settled.splice(0).forEach((done) => done());
      live.current.wake = () => {};
    };
  }, [stage]);

  const reach = useCallback(() => {
    live.current.wake();
    return new Promise<void>((resolve) => {
      live.current.settled.push(resolve);
      setTimeout(resolve, 700); // never waits for ever, for example in a hidden tab
    });
  }, []);

  const control = useMemo<CableControl>(() => ({
    async goTo(index) {
      if (live.current.index === index && live.current.out === 0) return;
      live.current.out = 1;
      await reach();
      live.current.index = index;
      await reach();
      live.current.out = 0;
      await reach();
    },
    jolt() {
      if (!still()) plug.current?.firstElementChild?.animate(
        [{ translate: '0' }, { translate: '-9px 2px' }, { translate: '4px -2px' }, { translate: '-3px' }, { translate: '0' }], { duration: 320 });
    },
    flow(on) {
      light.current?.classList.toggle('flowing', on);
    },
  }), [reach]);

  const drawing = (
    <svg className="cable" aria-hidden="true">
      <path ref={path} className="wire" />
      <path ref={light} className="charge" pathLength={100} />
      <g ref={plug}>
        <g>
          <rect className="prong" x={-4} y={-17} width={PRONGS + 4} height={8} rx={2} />
          <rect className="prong" x={-4} y={9} width={PRONGS + 4} height={8} rx={2} />
          <rect className="plug" x={-BODY} y={-29} width={BODY} height={58} rx={8} />
          <path className="grip" d={`M${-BODY} -20 a8 8 0 0 1 8 -9 V29 a8 8 0 0 1 -8 -9 Z`} />
        </g>
      </g>
    </svg>
  );
  return { control, drawing };
}
