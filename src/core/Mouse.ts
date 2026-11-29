import { lerp } from "three/src/math/MathUtils.js";
import { Vector2 } from "three/src/math/Vector2.js";
import { events } from "../util/responsive";
import { NO_RAYCAST_CLASS } from "./constants";
import { type FrameState, TUNED_FPS } from "./RAF";

/** Line / page pixel scales matching standard browser wheel normalization without per-event object allocs. */
const WHEEL_LINE_PX = 40;
const WHEEL_PAGE_PX = 800;

// Click/tap classification follows common UI slop: short release plus little pointer travel.
const CLICK_MAX_DURATION_MS = 500;
const MOUSE_CLICK_MOVE_THRESHOLD_PX = 5;
const TOUCH_CLICK_MOVE_THRESHOLD_PX = 12;
/** A fling, a finger's or a mouse's, slows the way UIScrollView's normal deceleration does: 0.2% of its
 * speed lost each ms. */
const FLING_FRICTION = 0.998 ** (1000 / TUNED_FPS);
const DRAG_MOMENTUM_STOP_THRESHOLD_SQ = 0.000025;
/** Frames a native scroller sits still, with no finger on it, before it goes back to mid-range. */
const SCROLLER_SETTLE_FRAMES = 12;
/** A fling leaves at the pointer's average speed over its last this-many ms, so a pointer held still
 * before letting go lets go without one. */
const RELEASE_WINDOW_MS = 50;
/** Moves a drag keeps for reading back: over 100 ms of them at 240 Hz, over 60 ms of a 1000 Hz mouse's. */
const DRAG_TRAIL_LENGTH = 64;
/** A wheel event moving this many CSS px or more is a mouse wheel's notch; a trackpad's run smaller. */
const WHEEL_NOTCH_PX = 50;
/** A wheel's glide stops under this many CSS px per frame. */
const WHEEL_GLIDE_STOP_PX = 0.05;

const NO_RAYCAST_SELECTOR = `.${NO_RAYCAST_CLASS}`;

export const SCROLL_DIRECTION = {
  DOWN: 1,
  UP: 2,
  LEFT: 3,
  RIGHT: 4,
  NONE: 5,
} as const;

export interface MouseDragState {
  start: Vector2;
  active: boolean;
  isDragging: boolean;
  startTime: number;
  momentumVelocity: Vector2;
  /** A finger, not a mouse: the scroll follows it 1:1 instead of easing after it. */
  touch: boolean;
}

export interface MouseScrollState {
  ease: number;
  current: Vector2;
  target: Vector2;
  last: Vector2;
  velocity: Vector2;
  dragStart: Vector2;
}

const isTouchEvent = (e: MouseEvent | TouchEvent) => "changedTouches" in e;

let lastUiTarget: EventTarget | null = null;
let lastUiResult = false;
/** True when the event originated inside an element flagged with `NO_RAYCAST_CLASS` — UI panels
 * mark themselves with this class so input-driven scene behaviors (raycast, scroll, drag) don't
 * fire while interacting with overlay UI. Caches the most recent target to skip repeated `.closest()`
 * ancestor walks during high-frequency pointer/touch moves. */
const isOverUi = (e: Event) => {
  const { target } = e;
  if (target === lastUiTarget) return lastUiResult;
  lastUiTarget = target;
  lastUiResult = target instanceof Element && target.closest(NO_RAYCAST_SELECTOR) !== null;
  return lastUiResult;
};

const clickMoveThreshold = (e: MouseEvent | TouchEvent) =>
  isTouchEvent(e) ? TOUCH_CLICK_MOVE_THRESHOLD_PX : MOUSE_CLICK_MOVE_THRESHOLD_PX;

/** Fixed-capacity ring buffer of a drag's recent scroll targets at their moves' timestamps, oldest first.
 * Zero heap allocations per push/read. */
class DragTrail {
  private times = new Float64Array(DRAG_TRAIL_LENGTH);
  private xs = new Float64Array(DRAG_TRAIL_LENGTH);
  private ys = new Float64Array(DRAG_TRAIL_LENGTH);
  private head = 0;
  private length = 0;

  clear() {
    this.head = 0;
    this.length = 0;
  }

  push(time: number, { x, y }: Vector2) {
    if (this.length > 0) {
      const lastIdx = (this.head + this.length - 1) % DRAG_TRAIL_LENGTH;
      // WebKit stamps events in whole ms, so moves can share a stamp: the later one wins.
      if (time <= this.times[lastIdx]!) {
        this.xs[lastIdx] = x;
        this.ys[lastIdx] = y;
        return;
      }
    }
    let idx: number;
    if (this.length < DRAG_TRAIL_LENGTH) {
      idx = (this.head + this.length) % DRAG_TRAIL_LENGTH;
      this.length++;
    } else {
      idx = this.head;
      this.head = (this.head + 1) % DRAG_TRAIL_LENGTH;
    }
    this.times[idx] = time;
    this.xs[idx] = x;
    this.ys[idx] = y;
  }

  /** The target at `time`, between the moves around it; past the newest, carried on along the last move
   * for up to half its length, so a move that lands late doesn't stall the scroll for a frame. */
  read(time: number, out: Vector2) {
    const len = this.length;
    if (len === 0) return out;
    let prevIdx = -1;
    let olderIdx = -1;
    for (let i = 0; i < len; i++) {
      const idx = (this.head + i) % DRAG_TRAIL_LENGTH;
      const sampleTime = this.times[idx]!;
      if (sampleTime > time) {
        if (olderIdx === -1) return out.set(this.xs[idx]!, this.ys[idx]!);
        const olderTime = this.times[olderIdx]!;
        const t = (time - olderTime) / (sampleTime - olderTime);
        return out.set(lerp(this.xs[olderIdx]!, this.xs[idx]!, t), lerp(this.ys[olderIdx]!, this.ys[idx]!, t));
      }
      prevIdx = olderIdx;
      olderIdx = idx;
    }
    if (prevIdx === -1) return out.set(this.xs[olderIdx]!, this.ys[olderIdx]!);
    const olderTime = this.times[olderIdx]!;
    const span = olderTime - this.times[prevIdx]!;
    const t = Math.min(time - olderTime, span / 2) / span;
    const ox = this.xs[olderIdx]!;
    const oy = this.ys[olderIdx]!;
    return out.set(ox + (ox - this.xs[prevIdx]!) * t, oy + (oy - this.ys[prevIdx]!) * t);
  }
}

class MouseClass {
  isSingleton = true;
  blockedByUI = false;
  /** False until the first pointer event arrives. Until then `position` sits at NDC origin (0, 0)
   * so any consumer doing trig with it (e.g. spiral mouse-parallax tilt) reads neutral instead of
   * a stale "off-screen" sentinel. Per-frame raycast consumers gate on this so picking doesn't
   * fire from the origin before the user has actually pointed at anything. */
  hasMoved = false;

  /** Window-relative NDC (y up). */
  position = new Vector2();
  velocity = new Vector2();
  scroll: MouseScrollState = {
    ease: 0.15,
    current: new Vector2(),
    target: new Vector2(),
    last: new Vector2(),
    velocity: new Vector2(),
    dragStart: new Vector2(),
  };
  scrollDirection = new Vector2(SCROLL_DIRECTION.NONE, SCROLL_DIRECTION.NONE);
  drag: MouseDragState = {
    start: new Vector2(),
    active: false,
    isDragging: false,
    startTime: 0,
    momentumVelocity: new Vector2(),
    touch: false,
  };
  lastUpWasClick = false;
  /** Refreshes a touch drag reads behind each frame. Its moves are timestamped, so reading a little behind
   * the newest steps the scroll evenly however the moves land between frames; 0 reads the newest. */
  touchReadDelay = 1;
  /** Scroll units per CSS px, on each axis, for every input: a wheel or trackpad's delta, a mouse or touch
   * drag's travel and an attached scroller's offset. Set it so whatever is under the pointer moves with it,
   * and each input then scrolls the same on-screen distance whatever the scroll units mean. */
  scrollPerPx = new Vector2(1, 1);
  /** Share of a mouse wheel's glide speed kept each frame. A notch scrolls as far at any value; higher glides
   * it out longer, and 0 lands it at once for the scroll ease to take. */
  wheelFriction = 0.93;
  /** Ms a press held still waits before it becomes a drag anyway. */
  longPressDragMs = 500;

  private lastPosition = new Vector2();
  /** A mouse wheel's notches as a glide, in CSS px per frame. */
  private wheelVelocity = new Vector2();
  private lastTime: number | null = null;
  private dragStartPx = new Vector2();
  private dragTrail = new DragTrail();
  private releaseScratch = new Vector2();
  /** The press landed on a fling and stopped it, so lifting it isn't a click. */
  private stoppedFling = false;
  private scroller: HTMLElement | null = null;
  private scrollerOffset = new Vector2();
  private scrollerLast = new Vector2();
  private scrollerStillFrames = 0;
  private isScrollLocked = false;
  private dragLongPressTimeout: number | null = null;
  private handledWheelEvents = new WeakSet<WheelEvent>();
  private initialized = false;
  private viewportWidth = 1;
  private viewportHeight = 1;
  private activeTouchId: number | null = null;
  private pointerPxX = 0;
  private pointerPxY = 0;

  private syncViewport = () => {
    this.viewportWidth = window.innerWidth || 1;
    this.viewportHeight = window.innerHeight || 1;
  };

  /** Writes event client coordinates into `pointerPxX`/`pointerPxY` without allocating; returns false when
   * a secondary finger moves/lifts during an active touch drag. */
  private readPointerPx(e: MouseEvent | TouchEvent): boolean {
    if ("changedTouches" in e) {
      const touches = e.changedTouches;
      if (this.activeTouchId !== null) {
        for (let i = 0; i < touches.length; i++) {
          const touch = touches[i]!;
          if (touch.identifier === this.activeTouchId) {
            this.pointerPxX = touch.clientX;
            this.pointerPxY = touch.clientY;
            return true;
          }
        }
        return false;
      }
      const first = touches[0];
      if (!first) return false;
      this.pointerPxX = first.clientX;
      this.pointerPxY = first.clientY;
      return true;
    }
    this.pointerPxX = e.clientX;
    this.pointerPxY = e.clientY;
    return true;
  }

  private clearLongPressTimeout = () => {
    if (this.dragLongPressTimeout === null) return;
    window.clearTimeout(this.dragLongPressTimeout);
    this.dragLongPressTimeout = null;
  };

  private startDrag = (now = performance.now()) => {
    if (!this.drag.active || this.drag.isDragging) return;
    this.clearLongPressTimeout();
    this.drag.isDragging = true;
    // A finger's scroll follows it 1:1 from here, so the travel that told the drag from a tap is slop, as
    // in native scrolling, rather than a jump.
    if (this.drag.touch) {
      this.drag.start.copy(this.position);
      this.scroll.dragStart.copy(this.scroll.target);
    }
    this.dragTrail.clear();
    this.dragTrail.push(now, this.scroll.target);
  };

  private updatePosition = (e: MouseEvent | TouchEvent, now: number): boolean => {
    if (!this.readPointerPx(e)) return false;
    this.blockedByUI = isOverUi(e);
    this.lastTime ??= now;

    const vw = this.viewportWidth || window.innerWidth || 1;
    const vh = this.viewportHeight || window.innerHeight || 1;
    this.position.set((this.pointerPxX / vw) * 2 - 1, -(this.pointerPxY / vh) * 2 + 1);
    this.hasMoved = true;

    const delta = Math.max(now - this.lastTime, 1);
    this.velocity.set((this.position.x - this.lastPosition.x) / delta, (this.position.y - this.lastPosition.y) / delta);
    this.lastTime = now;
    this.lastPosition.copy(this.position);
    return true;
  };

  private updateDragTarget = (now: number) => {
    // One NDC unit spans half the viewport on each axis.
    const vw = this.viewportWidth || window.innerWidth || 1;
    const vh = this.viewportHeight || window.innerHeight || 1;
    const targetX = this.scroll.dragStart.x - (this.position.x - this.drag.start.x) * (vw / 2) * this.scrollPerPx.x;
    const targetY = this.scroll.dragStart.y + (this.position.y - this.drag.start.y) * (vh / 2) * this.scrollPerPx.y;

    this.scroll.target.set(targetX, targetY);
    this.dragTrail.push(now, this.scroll.target);
  };

  /** The fling leaves at the pointer's recent speed, in scroll units per `TUNED_FPS` frame. A finger's
   * leaves from where the scroll shows, so it carries the drag on instead of jumping to the finger and
   * easing after it; a mouse's carries on from its target, which the scroll eases after all along. */
  private releaseDrag = (now: number) => {
    const from = this.dragTrail.read(now - RELEASE_WINDOW_MS, this.releaseScratch);
    this.drag.momentumVelocity
      .subVectors(this.scroll.target, from)
      .multiplyScalar(1000 / TUNED_FPS / RELEASE_WINDOW_MS);
    if (this.drag.touch) this.scroll.target.copy(this.scroll.current);
  };

  // Timed by the events' own timestamps rather than when their handlers ran, so a busy frame between two
  // moves doesn't skew the drag velocity.
  private handleMousemove = (e: MouseEvent | TouchEvent) => {
    const now = e.timeStamp;
    if (!this.updatePosition(e, now)) return;

    if (!this.drag.active || this.isScrollLocked || this.scroller) return;

    const threshold = clickMoveThreshold(e);
    const clickDeltaX = this.pointerPxX - this.dragStartPx.x;
    const clickDeltaY = this.pointerPxY - this.dragStartPx.y;

    if (!this.drag.isDragging && clickDeltaX * clickDeltaX + clickDeltaY * clickDeltaY > threshold * threshold) {
      this.startDrag(now);
    }

    if (this.drag.isDragging) {
      this.updateDragTarget(now);
    }
  };

  private handleMousedown = (e: MouseEvent | TouchEvent) => {
    if ("changedTouches" in e && this.activeTouchId !== null) return;
    this.clearLongPressTimeout();
    if (isOverUi(e)) return;
    if ("changedTouches" in e) {
      const first = e.changedTouches[0];
      if (!first) return;
      this.activeTouchId = first.identifier;
    }
    const now = e.timeStamp;
    if (!this.updatePosition(e, now)) return;
    this.lastUpWasClick = false;
    if (this.isScrollLocked) return;
    this.drag.touch = isTouchEvent(e);
    this.stoppedFling = this.drag.touch && this.drag.momentumVelocity.lengthSq() > 0;
    this.drag.active = true;
    this.drag.isDragging = false;
    this.drag.startTime = now;
    this.drag.start.copy(this.position);
    this.dragStartPx.set(this.pointerPxX, this.pointerPxY);
    this.scroll.dragStart.copy(this.scroll.target);
    this.drag.momentumVelocity.set(0, 0);
    this.wheelVelocity.set(0, 0);
    this.scroll.velocity.set(0, 0);
    // With a scroller attached the browser decides what's a drag.
    if (!this.scroller) this.dragLongPressTimeout = window.setTimeout(this.startDrag, this.longPressDragMs);
  };

  private handleMouseup = (e: MouseEvent | TouchEvent) => {
    if (!this.drag.active) {
      this.lastUpWasClick = false;
      return;
    }

    const now = e.timeStamp;
    if (!this.updatePosition(e, now)) return;
    this.activeTouchId = null;
    this.clearLongPressTimeout();

    const threshold = clickMoveThreshold(e);
    const deltaX = this.pointerPxX - this.dragStartPx.x;
    const deltaY = this.pointerPxY - this.dragStartPx.y;
    const movedBeyondClick = deltaX * deltaX + deltaY * deltaY > threshold * threshold;
    const heldTooLong = now - this.drag.startTime > CLICK_MAX_DURATION_MS;
    this.lastUpWasClick = !this.drag.isDragging && !movedBeyondClick && !heldTooLong && !this.stoppedFling;

    if (this.drag.isDragging && !this.scroller) {
      this.updateDragTarget(now);
      this.releaseDrag(now);
    }

    this.drag.active = false;
    this.drag.isDragging = false;

    if (this.lastUpWasClick) {
      this.drag.momentumVelocity.set(0, 0);
    }
  };

  /** Ends a press without a click or a fling: the system took the touch (a gesture of its own, an alert),
   * or scrolling was locked. */
  private cancelDrag = () => {
    this.clearLongPressTimeout();
    this.activeTouchId = null;
    this.lastUpWasClick = false;
    this.drag.active = false;
    this.drag.isDragging = false;
  };

  /**
   * Scrolls by a wheel event's travel in CSS px, through `scrollPerPx`, as far as a page would scroll for it.
   * A trackpad moves the scroll straight away, since its inertia arrives as more events. A mouse wheel's
   * notch, which has none, glides there under `wheelFriction`. False over UI, which keeps the wheel. Each
   * event counts once, so a page can hand one over before it reaches the window's listener.
   */
  handleWheel = (e: WheelEvent) => {
    if (isOverUi(e)) return false;
    if (this.handledWheelEvents.has(e) || this.isScrollLocked) return true;
    this.handledWheelEvents.add(e);

    const modeScale =
      e.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? WHEEL_LINE_PX
        : e.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? WHEEL_PAGE_PX
          : 1;
    const pixelX = e.deltaX * modeScale;
    const pixelY = e.deltaY * modeScale;
    this.drag.momentumVelocity.set(0, 0);
    const notch =
      e.deltaMode !== WheelEvent.DOM_DELTA_PIXEL || Math.max(Math.abs(pixelX), Math.abs(pixelY)) >= WHEEL_NOTCH_PX;
    if (notch && this.wheelFriction > 0) {
      // The glide travels `speed * friction / (1 - friction)` in all, so this speed covers the notch.
      const speed = (1 - this.wheelFriction) / this.wheelFriction;
      this.wheelVelocity.x += pixelX * speed;
      this.wheelVelocity.y += pixelY * speed;
      return true;
    }
    this.scroll.target.x += pixelX * this.scrollPerPx.x;
    this.scroll.target.y += pixelY * this.scrollPerPx.y;
    return true;
  };

  init = () => {
    if (this.initialized) return;
    this.initialized = true;
    this.syncViewport();
    window.addEventListener("resize", this.syncViewport, { passive: true });
    // Nothing here calls `preventDefault`, so the browser never has to wait on these to scroll.
    window.addEventListener(events.move, this.handleMousemove as EventListener, { passive: true });
    window.addEventListener(events.down, this.handleMousedown as EventListener, { passive: true });
    window.addEventListener(events.up, this.handleMouseup as EventListener, { passive: true });
    if (events.cancel) window.addEventListener(events.cancel, this.cancelDrag, { passive: true });

    if (events.wheel) window.addEventListener("wheel", this.handleWheel, { passive: true });
  };

  /**
   * Hand touch scrolling to a native scroller over the scene, or back to drags with `null`. A finger then
   * scrolls it as the platform scrolls any page, tracking, flinging, decelerating, and stopping on a tap, and
   * `scroll` follows its offset through `scrollPerPx`. Give it a range many screens long; it goes back to the
   * middle once it settles, so it never runs out.
   */
  attachScroller = (element: HTMLElement | null) => {
    this.scroller?.removeEventListener("scroll", this.readScroller);
    this.scroller = element;
    if (!element) return;
    element.addEventListener("scroll", this.readScroller, { passive: true });
    this.centerScroller();
  };

  /** The attached scroller back to the middle of its range, without moving `scroll`. Call it after the
   * scroller's size or scrolling axes change. */
  centerScroller = () => {
    const scroller = this.scroller;
    if (!scroller) return;
    scroller.scrollLeft = (scroller.scrollWidth - scroller.clientWidth) / 2;
    scroller.scrollTop = (scroller.scrollHeight - scroller.clientHeight) / 2;
    this.readScroller();
    this.scrollerLast.copy(this.scrollerOffset);
    this.scrollerStillFrames = 0;
  };

  // Scroll events land in the frame's rendering steps ahead of its animation callbacks, so `update` reads
  // this frame's offset without asking for layout itself.
  private readScroller = () => {
    if (this.scroller) this.scrollerOffset.set(this.scroller.scrollLeft, this.scroller.scrollTop);
  };

  /** The scroller's movement since the last frame, into `scroll`: under a finger it's a drag, after the
   * lift its fling, read back as `drag.momentumVelocity`. */
  private followScroller(frames: number) {
    // A finger moving left or up scrolls the scroller forward, as a drag moves `scroll` forward.
    const stepX = (this.scrollerOffset.x - this.scrollerLast.x) * this.scrollPerPx.x;
    const stepY = (this.scrollerOffset.y - this.scrollerLast.y) * this.scrollPerPx.y;
    this.scrollerLast.copy(this.scrollerOffset);
    const moving = stepX !== 0 || stepY !== 0;
    this.drag.isDragging = this.drag.active && (this.drag.isDragging || moving);
    this.drag.momentumVelocity.set(0, 0);
    if (moving && !this.isScrollLocked) {
      this.scroll.target.x += stepX;
      this.scroll.target.y += stepY;
      this.scroll.current.x += stepX;
      this.scroll.current.y += stepY;
      if (!this.drag.active) this.drag.momentumVelocity.set(stepX / frames, stepY / frames);
    }
    this.scrollerStillFrames = moving || this.drag.active ? 0 : this.scrollerStillFrames + 1;
    if (this.scrollerStillFrames === SCROLLER_SETTLE_FRAMES) this.centerScroller();
  }

  setScrollLocked = (isLocked: boolean) => {
    if (this.isScrollLocked === isLocked) return;
    this.isScrollLocked = isLocked;
    if (isLocked) this.reset();
  };

  reset = () => {
    this.cancelDrag();
    this.drag.momentumVelocity.set(0, 0);
    this.wheelVelocity.set(0, 0);
    this.scroll.velocity.set(0, 0);
    this.scroll.current.set(0, 0);
    this.scroll.target.set(0, 0);
    this.scroll.last.set(0, 0);
    this.scroll.dragStart.set(0, 0);
    this.scrollDirection.set(SCROLL_DIRECTION.NONE, SCROLL_DIRECTION.NONE);
    this.dragTrail.clear();
  };

  private applyMomentum(frames: number) {
    if (this.drag.momentumVelocity.lengthSq() > DRAG_MOMENTUM_STOP_THRESHOLD_SQ) {
      this.drag.momentumVelocity.multiplyScalar(FLING_FRICTION ** frames);
      this.scroll.target.addScaledVector(this.drag.momentumVelocity, frames);
    } else {
      this.drag.momentumVelocity.set(0, 0);
    }
  }

  private glideWheel(frames: number) {
    const velocity = this.wheelVelocity;
    if (Math.max(Math.abs(velocity.x), Math.abs(velocity.y)) < WHEEL_GLIDE_STOP_PX) {
      velocity.set(0, 0);
      return;
    }
    // Over `frames` the glide covers the sum of its speeds as they decay, its exact path at `TUNED_FPS`.
    const decay = this.wheelFriction ** frames;
    const travel = (this.wheelFriction * (1 - decay)) / (1 - this.wheelFriction);
    this.scroll.target.x += velocity.x * travel * this.scrollPerPx.x;
    this.scroll.target.y += velocity.y * travel * this.scrollPerPx.y;
    velocity.multiplyScalar(decay);
  }

  /** Momentum, friction, and the scroll ease are per `TUNED_FPS` frame, scaled by `frame.frames`. */
  update = (frame: FrameState) => {
    const { frames } = frame;
    if (frames === 0) return;

    if (this.scroller) this.followScroller(frames);
    else if (!this.drag.active) this.applyMomentum(frames);
    this.glideWheel(frames);

    const syntheticTouch = this.drag.touch && !this.scroller;
    if (syntheticTouch && this.drag.isDragging) {
      this.dragTrail.read(frame.timestamp - this.touchReadDelay * frame.interval, this.scroll.current);
    } else if (syntheticTouch && this.drag.momentumVelocity.lengthSq() > 0) {
      this.scroll.current.copy(this.scroll.target);
    } else {
      this.scroll.current.lerp(this.scroll.target, frame.lerpFactor(this.scroll.ease));
    }

    // Per tuned frame, so direction thresholds and `scroll.velocity` read the same at any refresh rate.
    const scrollDeltaX = (this.scroll.current.x - this.scroll.last.x) / frames;
    const scrollDeltaY = (this.scroll.current.y - this.scroll.last.y) / frames;

    if (scrollDeltaX > 0.01) {
      this.scrollDirection.x = SCROLL_DIRECTION.RIGHT;
    } else if (scrollDeltaX < -0.01) {
      this.scrollDirection.x = SCROLL_DIRECTION.LEFT;
    } else {
      this.scrollDirection.x = SCROLL_DIRECTION.NONE;
    }

    if (scrollDeltaY > 0.01) {
      this.scrollDirection.y = SCROLL_DIRECTION.DOWN;
    } else if (scrollDeltaY < -0.01) {
      this.scrollDirection.y = SCROLL_DIRECTION.UP;
    } else {
      this.scrollDirection.y = SCROLL_DIRECTION.NONE;
    }

    this.scroll.velocity.set(scrollDeltaX / 10, scrollDeltaY / 10);

    this.scroll.last.copy(this.scroll.current);
  };

  destroy = () => {
    this.clearLongPressTimeout();
    window.removeEventListener(events.move, this.handleMousemove as EventListener);
    window.removeEventListener(events.down, this.handleMousedown as EventListener);
    window.removeEventListener(events.up, this.handleMouseup as EventListener);
    if (events.cancel) window.removeEventListener(events.cancel, this.cancelDrag);

    if (events.wheel) window.removeEventListener("wheel", this.handleWheel);

    this.attachScroller(null);
    this.handledWheelEvents = new WeakSet<WheelEvent>();
  };
}

export const Mouse = new MouseClass();
