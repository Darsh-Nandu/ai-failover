import { useCallback, useEffect, useMemo, useRef, type PointerEvent, type RefObject } from 'react';
import { sleep, still } from './hooks.tsx';

/** Moves the plug. Each call ends when the movement does. */
export interface CableControl {
  goTo(index: number): Promise<void>;
  jolt(): void;
  flow(on: boolean): void;
  /** A small tug, to show that the plug can be moved. */
  tug(): Promise<void>;
}

/** What happens when somebody moves the plug by hand. */
export interface Hand {
  enabled: boolean;
  /** The provider the plug would go to if it was let go now. Null when it would go back. */
  onAim(index: number | null): void;
  onConnect(index: number): void;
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
 * The plug can be picked up. Then it is drawn in front of the board until it is in a socket again.
 */
export function useCable(stage: RefObject<HTMLElement | null>, hand: Hand) {
  const svg = useRef<SVGSVGElement>(null);
  const path = useRef<SVGPathElement>(null);
  const light = useRef<SVGPathElement>(null);
  const plug = useRef<SVGGElement>(null);
  const live = useRef({
    index: 0, out: 0, wake: () => {}, settled: [] as (() => void)[],
    /** Counts the movements, so that a new one ends the one before it. */
    turn: 0,
    /** Where the plug is, and where the hand holds it. Both inside the stage. */
    at: { x: 0, y: 0 },
    held: null as { x: number; y: number; dx: number; dy: number; aim: number | null } | null,
  });
  const latest = useRef(hand);
  latest.current = hand;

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
      const held = live.current.held;
      if (held) {
        // Follows the hand exactly. The speed is only for the tilt, and for the swing when it is let go
        x.speed += ((held.x - x.value) / dt - x.speed) * 0.3;
        y.speed += ((held.y - y.value) / dt - y.speed) * 0.3;
        x.value = held.x;
        y.value = held.y;
        slackX.step((startX + x.value) / 2, dt);
        slackY.step((startY + y.value) / 2, dt);
      } else if (!placed || still()) {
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

      live.current.at = { x: x.value, y: y.value };
      const back = x.value - BODY * size; // where the cable enters the plug
      const swingX = slackX.value - (startX + x.value) / 2;
      const swingY = slackY.value - (startY + y.value) / 2;
      let line: string;
      if (narrow) {
        // Down the left edge, then into the row
        const drop = Math.max(20, y.value - startY);
        line = `M${startX} ${startY} C${startX + swingX} ${startY + drop * 0.75} ${startX - 3 + swingX} ${y.value} ${back + 12} ${y.value}`;
      } else {
        const reach = Math.max(60, (back - startX) * 0.62);
        const sag = 26;
        line = `M${startX} ${startY} C${startX + reach + swingX} ${startY + sag + swingY * 1.6} ${back - reach + swingX} ${y.value + sag + swingY * 1.6} ${back + 4} ${y.value}`;
      }
      path.current!.setAttribute('d', line);
      light.current!.setAttribute('d', line);
      plug.current.setAttribute('transform', `translate(${x.value} ${y.value}) scale(${size}) rotate(${Math.max(-14, Math.min(14, y.speed * 0.012))})`);

      if (held) {
        quiet = Math.abs(x.speed) + Math.abs(y.speed) + Math.abs(slackX.speed) + Math.abs(slackY.speed) > 2 ? 0 : quiet + 1;
        return void (frame = quiet > 40 ? 0 : requestAnimationFrame(draw));
      }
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
      if (live.current.held) {
        // A question was sent while the plug was in the hand
        live.current.held = null;
        live.current.out = 1;
        latest.current.onAim(null);
      }
      if (live.current.index === index && live.current.out === 0) return;
      const turn = ++live.current.turn;
      live.current.out = 1;
      await reach();
      if (turn !== live.current.turn) return;
      live.current.index = index;
      await reach();
      if (turn !== live.current.turn) return;
      delete svg.current?.dataset.held; // a hand may have let go just before
      live.current.out = 0;
      await reach();
    },
    async tug() {
      if (still() || live.current.held) return;
      const turn = live.current.turn;
      for (const out of [0.32, 0, 0.32, 0]) {
        if (turn !== live.current.turn || live.current.held) return;
        live.current.out = out;
        live.current.wake();
        await sleep(190);
      }
    },
    jolt() {
      if (!still()) plug.current?.lastElementChild?.animate(
        [{ translate: '0' }, { translate: '-9px 2px' }, { translate: '4px -2px' }, { translate: '-3px' }, { translate: '0' }], { duration: 320 });
    },
    flow(on) {
      light.current?.classList.toggle('flowing', on);
    },
  }), [reach]);

  /** The hand on the stage, and the row it points at. Far away from the board there is none. */
  const follow = (e: PointerEvent) => {
    const { held } = live.current;
    const box = stage.current!;
    if (!held) return;
    const base = box.getBoundingClientRect();
    held.x = Math.max(BODY, Math.min(base.width, e.clientX - base.left - held.dx));
    held.y = Math.max(0, Math.min(base.height, e.clientY - base.top - held.dy));
    const rows = [...box.querySelectorAll('[data-socket]')].map((s) => s.parentElement!.getBoundingClientRect());
    const outlet = box.querySelector('[data-outlet]')!.getBoundingClientRect();
    const y = held.y + base.top;
    const gap = (r: DOMRect) => Math.max(r.top - y, y - r.bottom, 0);
    const nearest = rows.reduce((best, r, i) => (gap(r) < gap(rows[best]!) ? i : best), 0);
    const tooFar = gap(rows[nearest]!) > 70 || (base.width >= 940 && held.x + base.left < (outlet.right + rows[nearest]!.left) / 2 - 40);
    const aim = tooFar ? null : nearest;
    if (aim !== held.aim) latest.current.onAim((held.aim = aim));
    live.current.wake();
  };

  const pickUp = (e: PointerEvent<SVGGElement>) => {
    if (!latest.current.enabled || e.button !== 0 || live.current.held) return;
    e.preventDefault(); // no text gets selected on the way
    e.currentTarget.setPointerCapture(e.pointerId);
    const base = stage.current!.getBoundingClientRect();
    const { at } = live.current;
    live.current.turn++;
    live.current.held = { ...at, dx: e.clientX - base.left - at.x, dy: e.clientY - base.top - at.y, aim: null };
    svg.current!.dataset.held = '';
    follow(e);
  };

  const letGo = async (connect: boolean) => {
    const { held, index } = live.current;
    if (!held) return;
    const turn = ++live.current.turn;
    live.current.held = null;
    latest.current.onAim(null);
    const aim = connect ? held.aim : null;
    live.current.index = aim ?? index;
    live.current.out = 1;
    if (aim !== null) latest.current.onConnect(aim);
    // In front of the board until it is next to the socket, then in from behind
    await reach();
    if (turn !== live.current.turn) return;
    delete svg.current?.dataset.held;
    live.current.out = 0;
    await reach();
  };
  // A finger on the plug moves the plug, not the page. React's own touch events come too late for that
  useEffect(() => {
    const handle = plug.current!;
    const stay = (e: TouchEvent) => latest.current.enabled && e.preventDefault();
    handle.addEventListener('touchstart', stay, { passive: false });
    return () => handle.removeEventListener('touchstart', stay);
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && void letGo(false);
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  });

  const drawing = (
    <svg className="cable" aria-hidden="true" ref={svg}>
      <path ref={path} className="wire" />
      <path ref={light} className="charge" pathLength={100} />
      <g
        ref={plug} className="handle" data-fixed={!hand.enabled || undefined}
        onPointerDown={pickUp} onPointerMove={follow} onPointerUp={() => void letGo(true)} onPointerCancel={() => void letGo(false)}
      >
        <rect className="grab" x={-BODY - 16} y={-42} width={BODY + PRONGS + 18} height={84} />
        <g className="body">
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
